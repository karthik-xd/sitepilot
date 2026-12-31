const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall',
  'should', 'can', 'could', 'may', 'might', 'must', 'i', 'me', 'my',
  'you', 'your', 'we', 'our', 'they', 'their', 'it', 'its', 'this',
  'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'where',
  'when', 'why', 'how', 'to', 'of', 'in', 'on', 'at', 'by', 'for',
  'with', 'about', 'from', 'into', 'as', 'or', 'and', 'but', 'if',
  'then', 'than', 'so', 'please', 'tell', 'show', 'help', 'want',
  'need', 'find', 'get', 'make', 'page', 'site', 'website',
]);

/**
 * Tokenize natural language text into normalized search keywords.
 */
export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

/**
 * Compute normalized token overlap + substring bonus between query tokens and target text.
 */
export function scoreTextMatch(queryTokens, rawQuery, targetText) {
  if (!targetText) return 0;
  const targetLower = targetText.toLowerCase();
  const targetTokens = new Set(tokenize(targetLower));

  let hits = 0;
  for (const qt of queryTokens) {
    if (targetTokens.has(qt)) {
      hits += 1.0;
    } else if (targetLower.includes(qt)) {
      hits += 0.65;
    }
  }
  const normalizedQuery = rawQuery.toLowerCase().trim();
  const phraseBonus = normalizedQuery.length >= 4 && targetLower.includes(normalizedQuery) ? 1.5 : 0;
  return hits / Math.max(queryTokens.length, 1) + phraseBonus;
}

/**
 * Hybrid context-aware retriever combining:
 * 1) Real-time current-page DOM sections & interactive elements
 * 2) Site-wide SQLite FTS5 BM25 chunks
 * 3) Site navigation graph & cross-page interactive affordances
 */
export class HybridRetriever {
  constructor(store) {
    this.store = store;
  }

  retrieve({ siteId, query, snapshot = null, limit = 8 }) {
    const queryTokens = tokenize(query);
    const currentUrl = snapshot?.url || '';

    // 1. Site-wide FTS5 retrieval
    const ftsChunks = this.store.searchChunksFts(siteId, queryTokens, limit * 2);

    // 2. Score live DOM chunks from current page so dynamic/SPA content is always fresh
    const liveChunks = [];
    if (snapshot?.sections?.length) {
      for (const sec of snapshot.sections) {
        const text = `${sec.heading || ''} ${sec.content || ''}`;
        const score = scoreTextMatch(queryTokens, query, text);
        if (score > 0 || queryTokens.length === 0) {
          liveChunks.push({
            id: `live:${sec.selector || sec.heading}`,
            url: currentUrl,
            title: snapshot.title || '',
            heading: sec.heading || snapshot.title || 'Current Section',
            landmark: sec.landmark || 'main',
            content: sec.content,
            selectorHint: sec.selector || '',
            score: score + 0.35, // Slight freshness boost for current page context
            isLive: true,
          });
        }
      }
    }

    // 3. Merge & deduplicate chunks by URL + heading + content prefix
    const mergedMap = new Map();
    for (const c of liveChunks) {
      const key = `${c.url}|${c.heading}|${c.content.slice(0, 60)}`;
      mergedMap.set(key, c);
    }

    ftsChunks.forEach((c, idx) => {
      const key = `${c.url}|${c.heading}|${c.content.slice(0, 60)}`;
      const lexical = scoreTextMatch(queryTokens, query, `${c.title} ${c.heading} ${c.content}`);
      const rrf = 1 / (idx + 4);
      const currentBoost = c.url === currentUrl ? 0.25 : 0;
      const combined = lexical * 1.4 + rrf * 2 + currentBoost;

      if (!mergedMap.has(key)) {
        mergedMap.set(key, { ...c, score: combined, isLive: false });
      } else {
        const existing = mergedMap.get(key);
        existing.score = Math.max(existing.score, combined + 0.2);
      }
    });

    const rankedChunks = Array.from(mergedMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    // 4. Score current-page interactive elements
    const liveElements = (snapshot?.elements || [])
      .map((el) => {
        const hay = `${el.label || ''} ${el.name || ''} ${el.placeholder || ''} ${el.href || ''} ${el.landmark || ''}`;
        return {
          ...el,
          matchScore: scoreTextMatch(queryTokens, query, hay),
        };
      })
      .filter((el) => el.matchScore > 0.15)
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, 12);

    // 5. Discover relevant remote pages & nav edges across the site
    const sitePages = this.store.getSitePages(siteId);
    const graph = this.store.getSiteGraph(siteId);

    const candidatePages = sitePages
      .map((p) => {
        const headingText = (p.headings || []).map((h) => h.text).join(' ');
        const elemText = (p.elements || []).map((e) => e.label).join(' ');
        const hay = `${p.title} ${p.path} ${p.description} ${headingText} ${elemText}`;
        const pageScore = scoreTextMatch(queryTokens, query, hay);
        const matchingRemoteElements = (p.elements || [])
          .map((e) => ({
            ...e,
            matchScore: scoreTextMatch(queryTokens, query, `${e.label} ${e.name} ${e.placeholder || ''}`),
          }))
          .filter((e) => e.matchScore > 0.2)
          .sort((a, b) => b.matchScore - a.matchScore)
          .slice(0, 4);

        return {
          url: p.url,
          path: p.path,
          title: p.title,
          description: p.description,
          score: pageScore,
          matchingElements: matchingRemoteElements,
        };
      })
      .filter((p) => p.score > 0.15 || p.matchingElements.length > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const navMatches = graph.edges
      .map((edge) => ({
        ...edge,
        score: scoreTextMatch(queryTokens, query, `${edge.label} ${edge.target_url}`),
      }))
      .filter((e) => e.score > 0.15)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    const siteMapSummary = sitePages.slice(0, 25).map((p) => ({
      title: p.title,
      path: p.path,
      url: p.url,
      headings: (p.headings || []).slice(0, 5).map((h) => h.text),
    }));

    return {
      queryTokens,
      chunks: rankedChunks,
      liveElements,
      candidatePages,
      navMatches,
      siteMapSummary,
    };
  }
}
