import { scoreTextMatch, tokenize } from '../retrieval/retriever.js';

const SENSITIVE_KEYWORDS = [
  'checkout', 'purchase', 'buy now', 'pay', 'submit order', 'place order',
  'delete', 'remove', 'cancel', 'confirm booking', 'book appointment', 'submit',
];

/**
 * Universal AI Intent & Action Planning Engine.
 * Bridges natural language intent, live page DOM affordances, and retrieved
 * website knowledge to emit grounded answers, step-by-step guidance, or
 * executable cross-page navigation/action plans.
 */
export class IntentPlanner {
  constructor({ retriever, llmProvider, store }) {
    this.retriever = retriever;
    this.llmProvider = llmProvider;
    this.store = store;
  }

  async plan({
    siteId,
    sessionId,
    query,
    snapshot = null,
    modePreference = 'auto',
    resumePlan = false,
  }) {
    const session = this.store.getSession(sessionId, siteId);
    const effectiveQuery =
      resumePlan && session.activePlan?.pendingGoal
        ? session.activePlan.pendingGoal
        : query;

    // Retrieve grounded context from both live page DOM and site-wide index
    const retrieval = this.retriever.retrieve({
      siteId,
      query: effectiveQuery,
      snapshot,
      limit: 8,
    });

    // Fast deterministic handling for explicit browser/tab/scroll/exploration/extraction/server commands
    let plan = !resumePlan
      ? this.#matchBrowserOrExploreCommand(effectiveQuery, snapshot, retrieval, siteId)
      : null;

    if (!plan && this.llmProvider.isRemoteEnabled()) {
      plan = await this.#planWithLlm({
        query: effectiveQuery,
        snapshot,
        retrieval,
        history: session.history,
        modePreference,
      });
    }

    if (!plan) {
      plan = this.#planLocally({
        query: effectiveQuery,
        snapshot,
        retrieval,
        modePreference,
        resumePlan,
      });
    }

    // Validate & enrich selectors against actual live snapshot elements
    plan = this.#verifyPlanAgainstSnapshot(plan, snapshot, retrieval);

    // Update cross-page session state
    const updatedHistory = resumePlan
      ? session.history
      : [
          ...session.history,
          { role: 'user', content: effectiveQuery },
          { role: 'assistant', content: plan.answer, mode: plan.mode },
        ];

    const hasNavStep = (plan.steps || []).some((s) => s.actionType === 'navigate' || s.expectsNavigation);
    const activePlan =
      hasNavStep || (plan.steps || []).length > 1
        ? {
            pendingGoal: effectiveQuery,
            targetUrl: plan.targetUrl || null,
            mode: plan.mode,
            createdAt: new Date().toISOString(),
          }
        : null;

    this.store.saveSession({
      sessionId,
      siteId,
      history: updatedHistory,
      activePlan,
    });

    return {
      ...plan,
      provider: this.llmProvider.isRemoteEnabled() ? this.llmProvider.activeProvider : 'local-grounded',
      debug: {
        retrievedChunks: retrieval.chunks.length,
        liveElementsMatched: retrieval.liveElements.length,
        candidatePages: retrieval.candidatePages.map((p) => ({ title: p.title, path: p.path, score: Number(p.score.toFixed(2)) })),
      },
    };
  }

  async #planWithLlm({ query, snapshot, retrieval, history, modePreference }) {
    const systemPrompt = `You are SitePilot, a universal AI website assistant embedded into an arbitrary website.
You MUST ground every factual answer strictly in the provided RETRIEVED_CONTENT and CURRENT_PAGE_DOM. Never invent prices, policies, links, or UI elements not present in the context.
Output strictly valid JSON matching this schema:
{
  "mode": "answer" | "guide" | "act" | "clarify",
  "intent": "short snake_case summary of user intent",
  "answer": "clear, concise, accurate explanation grounded in retrieved facts, mentioning exact page/section names when relevant",
  "citations": [{ "title": string, "url": string, "heading": string, "snippet": string }],
  "highlightTarget": { "selector": string, "label": string, "message": string } | null,
  "targetUrl": string | null,
  "steps": [
    {
      "id": string,
      "instruction": string,
      "actionType": "highlight" | "click" | "type" | "select" | "scroll" | "scroll_dir" | "navigate" | "open_tab" | "history" | "list_tabs" | "switch_tab" | "close_tab" | "inspect_server",
      "targetSelector": string | null,
      "targetLabel": string | null,
      "value": string | null,
      "targetUrl": string | null,
      "expectsNavigation": boolean,
      "requiresConfirmation": boolean
    }
  ]
}
Rules:
- Use "act" when the user asks you to perform navigation, search, filtering, filling, or opening something (and modePreference is not "guide").
- Use "guide" when the user asks "how do I", "where is", "show me", or modePreference is "guide".
- Use "answer" for informational questions, and still include highlightTarget if an element or section on the current page matches.
- Only use selectors that appear verbatim in CURRENT_PAGE_DOM.elements or CURRENT_PAGE_DOM.headings.
- If the requested action is on a different page from CURRENT_PAGE_DOM.url, emit a "navigate" step (or click the matching nav link) first and explain that further steps continue on the target page.
- Set requiresConfirmation=true for form submissions, checkout, bookings, purchases, or destructive actions.`;

    const compactSnapshot = snapshot
      ? {
          url: snapshot.url,
          title: snapshot.title,
          landmarks: snapshot.landmarks,
          headings: (snapshot.headings || []).slice(0, 20),
          elements: (snapshot.elements || []).slice(0, 60),
        }
      : null;

    const userPrompt = JSON.stringify(
      {
        query,
        modePreference,
        recentHistory: history.slice(-4),
        CURRENT_PAGE_DOM: compactSnapshot,
        RETRIEVED_CONTENT: retrieval.chunks.slice(0, 6).map((c) => ({
          title: c.title,
          url: c.url,
          heading: c.heading,
          content: c.content.slice(0, 700),
          selectorHint: c.selectorHint,
        })),
        CANDIDATE_SITE_PAGES: retrieval.candidatePages,
        NAV_EDGES: retrieval.navMatches,
      },
      null,
      2
    );

    const parsed = await this.llmProvider.generateJson({ systemPrompt, userPrompt });
    if (!parsed || !parsed.mode || !parsed.answer) return null;
    return parsed;
  }

  /**
   * Handle direct browser/tab control, in-page exploration, extraction, and server discovery commands.
   */
  #matchBrowserOrExploreCommand(query, snapshot, retrieval, siteId) {
    const q = String(query || '').trim();
    const qLower = q.toLowerCase();
    const currentUrl = snapshot?.url || '';

    // 1. Capabilities ("what can you do", "then what u can do", "help")
    if (
      /\b(what (can )?(you|u) (can )?do|your capabilities|how can (you|u) help)\b/i.test(qLower) ||
      qLower === 'help'
    ) {
      const elCount = snapshot?.elements?.length || 0;
      const headCount = snapshot?.headings?.length || 0;
      return {
        mode: 'guide',
        intent: 'capabilities_and_page_overview',
        answer: [
          `On "${snapshot?.title || currentUrl || 'this page'}" (${headCount} sections, ${elCount} controls), I can:`,
          `• Explain/explore this page ("explain this webpage", "list links/buttons")`,
          `• Guide or act on controls ("click ...", "search for ...", "scroll down", "go back")`,
          `• Open/switch browser tabs ("open tab google.com", "list tabs")`,
          `• Background scrape & command ("bg scrape this site", "in background find emails", "bg jobs")`,
          `• Find server location & IP ("find location of this server", "server info")`,
        ].join('\n'),
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [],
      };
    }

    // 1b. Background web scraping, info taking, and background commanding
    if (/\b(bg|background)\s*(jobs?|queue|status|tasks?)\b/i.test(qLower) || /\b(check|list|show)\s+background\b/i.test(qLower)) {
      return {
        mode: 'act',
        intent: 'bg_jobs',
        answer: 'Checking background scraping and command queue...',
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: 'Fetch background job queue status.',
            actionType: 'bg_jobs',
            targetSelector: null,
            targetLabel: 'Background Jobs',
            value: null,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    const openBgTabMatch =
      q.match(/^(?:open|launch)\s+(?:a\s+)?(?:bg|background)\s+tab(?:\s+(?:(?:to|for|with)\s+)?(.+))?$/i) ||
      q.match(/^(?:open|launch|visit)\s+(.+?)\s+in\s+(?:the\s+)?(?:bg|background)(?:\s+tab)?$/i);
    if (openBgTabMatch) {
      const raw = (openBgTabMatch[1] || '').trim();
      const targetUrl = !raw
        ? 'https://www.google.com'
        : /^https?:\/\//i.test(raw)
          ? raw
          : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(raw)
            ? `https://${raw}`
            : `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
      return {
        mode: 'act',
        intent: 'open_background_tab',
        answer: `Opening ${targetUrl} quietly in a background tab (keeping your current page active).`,
        citations: [],
        highlightTarget: null,
        targetUrl,
        steps: [
          {
            id: 'step-1',
            instruction: `Open background tab: ${targetUrl}`,
            actionType: 'open_tab',
            targetSelector: null,
            targetLabel: targetUrl,
            value: 'background',
            targetUrl,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    const hasBgKeyword = /\b(in\s+(?:the\s+)?background|in\s+bg|\bbg\b|\bbackground)\b/i.test(qLower);
    if (hasBgKeyword) {
      const urlMatch = q.match(/https?:\/\/[^\s]+|[a-z0-9-]+(?:\.[a-z0-9-]{2,})+(?:\/\S*)?/i);
      const targetUrl = urlMatch
        ? urlMatch[0].startsWith('http')
          ? urlMatch[0]
          : `https://${urlMatch[0]}`
        : currentUrl || '';

      if (/\b(scrape|scarb\w*|crawl|index|scan|spider|extract\s+all)\b/i.test(qLower) && !/\b(find|answer|ask|summarize|extract\s+(?:email|phone|contact|price|info))\b/i.test(qLower)) {
        return {
          mode: 'act',
          intent: 'bg_crawl',
          answer: `Starting background web scraping & info extraction${targetUrl ? ` for ${targetUrl}` : ''}...`,
          citations: [],
          highlightTarget: null,
          targetUrl: targetUrl || null,
          steps: [
            {
              id: 'step-1',
              instruction: `Run background scrape & extraction${targetUrl ? ` on ${targetUrl}` : ''}.`,
              actionType: 'bg_crawl',
              targetSelector: null,
              targetLabel: 'Background Scrape',
              value: null,
              targetUrl: targetUrl || null,
              expectsNavigation: false,
              requiresConfirmation: false,
            },
          ],
        };
      }

      const cleanedTask = q
        .replace(/\b(in\s+(?:the\s+)?background|in\s+bg|\bbg\b|\bbackground|run|execute|command)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      return {
        mode: 'act',
        intent: 'bg_command',
        answer: `Queuing background command: "${cleanedTask || q}"...`,
        citations: [],
        highlightTarget: null,
        targetUrl: targetUrl || null,
        steps: [
          {
            id: 'step-1',
            instruction: `Execute in background: ${cleanedTask || q}`,
            actionType: 'bg_command',
            targetSelector: null,
            targetLabel: 'Background Command',
            value: cleanedTask || q,
            targetUrl: targetUrl || null,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    // 2. Server location / host / IP / diagnostics (handles natural phrasing & common typos like "loaction")
    const hasServerWord = /\b(server|host|ip|dns|backend)\b/i.test(qLower);
    const hasLocationWord = /\b(locat\w*|loact\w*|where|hosted|address|origin)\b/i.test(qLower);
    if (
      (hasServerWord && (hasLocationWord || /\b(find|check|get|show|info|lookup|detect)\b/i.test(qLower))) ||
      /\b(loaction|location)\b.*\b(u|you|server|site|page)\b/i.test(qLower) ||
      /\b(server location|ip address|dns lookup)\b/i.test(qLower)
    ) {
      const urlMatch = q.match(/https?:\/\/[^\s]+|[a-z0-9-]+(?:\.[a-z0-9-]{2,})+/i);
      const targetUrl = urlMatch
        ? urlMatch[0].startsWith('http')
          ? urlMatch[0]
          : `https://${urlMatch[0]}`
        : currentUrl || null;
      return {
        mode: 'act',
        intent: 'inspect_server',
        answer: `Checking server location, DNS/IP, headers, and endpoints${targetUrl ? ` for ${targetUrl}` : ''}...`,
        citations: [],
        highlightTarget: null,
        targetUrl,
        steps: [
          {
            id: 'step-1',
            instruction: `Inspect server location & network metadata${targetUrl ? ` (${targetUrl})` : ''}.`,
            actionType: 'inspect_server',
            targetSelector: null,
            targetLabel: 'Server Discovery',
            value: null,
            targetUrl,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    // 2. List / Switch / Close browser tabs (MV3 extension)
    if (/^(list|show|what)\s+(open\s+)?tabs\b/i.test(qLower)) {
      return {
        mode: 'act',
        intent: 'list_tabs',
        answer: 'Listing open tabs in this browser window...',
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: 'Query open browser tabs.',
            actionType: 'list_tabs',
            targetSelector: null,
            targetLabel: 'Tabs',
            value: null,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    const switchMatch = q.match(/^(?:switch|go)\s+to\s+tab\s+(.+)$/i);
    if (switchMatch) {
      const target = switchMatch[1].trim();
      return {
        mode: 'act',
        intent: 'switch_tab',
        answer: `Switching to tab matching "${target}"...`,
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: `Switch to tab "${target}".`,
            actionType: 'switch_tab',
            targetSelector: null,
            targetLabel: target,
            value: target,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    if (/^close\s+(this\s+)?tab$/i.test(qLower)) {
      return {
        mode: 'act',
        intent: 'close_tab',
        answer: 'Closing current tab after confirmation.',
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: 'Close the active browser tab.',
            actionType: 'close_tab',
            targetSelector: null,
            targetLabel: 'Close Tab',
            value: null,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: true,
          },
        ],
      };
    }

    // 3. Open new tab / open webpage / search web in new tab
    const openTabMatch =
      q.match(/^(?:open|launch)\s+(?:a\s+)?(?:new\s+)?tab(?:\s+(?:(?:to|for|with)\s+)?(.+))?$/i) ||
      q.match(/^(?:open|launch|visit)\s+(.+?)\s+in\s+(?:a\s+)?new\s+tab$/i) ||
      q.match(/^(?:open|visit)\s+(https?:\/\/\S+|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?)$/i);

    if (openTabMatch) {
      const rawTarget = (openTabMatch[1] || '').trim();
      let targetUrl = 'about:blank';

      if (!rawTarget || /^blank|empty$/i.test(rawTarget)) {
        targetUrl = 'https://www.google.com';
      } else if (/^console|3d graph|sitepilot$/i.test(rawTarget)) {
        targetUrl = currentUrl ? `${new URL(currentUrl).origin}/console` : 'http://127.0.0.1:3456/console';
      } else if (/^https?:\/\//i.test(rawTarget)) {
        targetUrl = rawTarget;
      } else if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(rawTarget)) {
        targetUrl = `https://${rawTarget}`;
      } else {
        // Check if target matches an indexed internal page on this website
        const matchedPage = retrieval.candidatePages[0];
        if (matchedPage && matchedPage.score >= 0.45) {
          targetUrl = matchedPage.url;
        } else {
          targetUrl = `https://www.google.com/search?q=${encodeURIComponent(rawTarget)}`;
        }
      }

      return {
        mode: 'act',
        intent: 'open_tab',
        answer: `Opening ${targetUrl} in a new browser tab.`,
        citations: [],
        highlightTarget: null,
        targetUrl,
        steps: [
          {
            id: 'step-1',
            instruction: `Open new tab: ${targetUrl}`,
            actionType: 'open_tab',
            targetSelector: null,
            targetLabel: targetUrl,
            value: 'auto_inject',
            targetUrl,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    // 4. Browser history & scroll controls
    if (/^(?:go\s+)?back$/i.test(qLower) || /^(?:go\s+)?forward$/i.test(qLower) || /^(?:reload|refresh)(?:\s+page)?$/i.test(qLower)) {
      const dir = /forward/i.test(qLower) ? 'forward' : /reload|refresh/i.test(qLower) ? 'reload' : 'back';
      return {
        mode: 'act',
        intent: 'browser_history',
        answer: `Executing browser ${dir}.`,
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: `Browser ${dir}`,
            actionType: 'history',
            targetSelector: null,
            targetLabel: dir,
            value: dir,
            targetUrl: null,
            expectsNavigation: true,
            requiresConfirmation: false,
          },
        ],
      };
    }

    if (/^scroll\s+(down|up|to\s+top|top|to\s+bottom|bottom)$/i.test(qLower)) {
      const dir = /up/i.test(qLower)
        ? 'up'
        : /top/i.test(qLower)
          ? 'top'
          : /bottom/i.test(qLower)
            ? 'bottom'
            : 'down';
      return {
        mode: 'act',
        intent: 'scroll_page',
        answer: `Scrolling ${dir} on the page.`,
        citations: [],
        highlightTarget: null,
        targetUrl: null,
        steps: [
          {
            id: 'step-1',
            instruction: `Scroll ${dir}`,
            actionType: 'scroll_dir',
            targetSelector: null,
            targetLabel: `Scroll ${dir}`,
            value: dir,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: false,
          },
        ],
      };
    }

    // 5. Targeted extraction (images, videos, docs, tables, phone numbers, emails)
    if (/\b(extract|get|grab|pull|fetch|list|show|find)\b/i.test(qLower)) {
      if (/\b(images?|imgs?|pictures?|photos?)\b/i.test(qLower)) {
        const liveImgs = snapshot?.media?.images || [];
        const siteImgs =
          liveImgs.length > 0
            ? liveImgs
            : this.store.getSitePages(siteId).flatMap((p) => p.media?.images || []);
        const unique = Array.from(new Map(siteImgs.map((i) => [i.src, i])).values()).slice(0, 12);
        return {
          mode: 'answer',
          intent: 'extract_images',
          answer: unique.length
            ? `Extracted ${unique.length} image(s):\n` +
              unique.map((i, idx) => `${idx + 1}. ${i.alt ? `[${i.alt}] ` : ''}${i.src}`).join('\n')
            : 'No visible <img> elements were found on the current page.',
          citations: [],
          highlightTarget: unique[0] ? { selector: 'img', label: unique[0].alt || 'Image', message: 'First image on page' } : null,
          targetUrl: null,
          steps: [],
        };
      }

      if (/\b(videos?|mp4|youtube|vimeo)\b/i.test(qLower)) {
        const liveVids = snapshot?.media?.videos || [];
        const siteVids =
          liveVids.length > 0
            ? liveVids
            : this.store.getSitePages(siteId).flatMap((p) => p.media?.videos || []);
        const unique = Array.from(new Map(siteVids.map((v) => [v.src, v])).values()).slice(0, 10);
        return {
          mode: 'answer',
          intent: 'extract_videos',
          answer: unique.length
            ? `Extracted ${unique.length} video(s):\n` +
              unique.map((v, idx) => `${idx + 1}. ${v.title} (${v.kind}) — ${v.src}`).join('\n')
            : 'No <video> or video embed <iframe> elements were found on this page.',
          citations: [],
          highlightTarget: null,
          targetUrl: null,
          steps: [],
        };
      }

      if (/\b(pdfs?|documents?|files?|downloads?)\b/i.test(qLower)) {
        const liveDocs = snapshot?.documents || [];
        const siteDocs =
          liveDocs.length > 0
            ? liveDocs
            : this.store.getSitePages(siteId).flatMap((p) => p.documents || []);
        const unique = Array.from(new Map(siteDocs.map((d) => [d.url, d])).values()).slice(0, 12);
        return {
          mode: 'answer',
          intent: 'extract_documents',
          answer: unique.length
            ? `Extracted ${unique.length} document(s):\n` +
              unique.map((d, idx) => `${idx + 1}. [${(d.ext || 'file').toUpperCase()}] ${d.label} — ${d.url}`).join('\n')
            : 'No downloadable PDF/Office document links were found on this page.',
          citations: [],
          highlightTarget: null,
          targetUrl: null,
          steps: [],
        };
      }

      if (/\b(phone|number|mobile|tel|email|mail|contact)\b/i.test(qLower)) {
        const corpus = [
          ...(snapshot?.sections || []).map((s) => s.content),
          ...retrieval.chunks.map((c) => c.content),
          ...this.store.getSitePages(siteId).slice(0, 6).flatMap((p) => p.elements.map((e) => `${e.label} ${e.href || ''}`)),
        ].join('\n');
        const emails = Array.from(new Set(corpus.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [])).slice(0, 8);
        const phones = Array.from(new Set(corpus.match(/(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?){2,4}\d{3,6}/g) || []))
          .map((p) => p.trim())
          .filter((p) => p.replace(/\D/g, '').length >= 7 && p.replace(/\D/g, '').length <= 15)
          .slice(0, 8);

        if (emails.length || phones.length) {
          return {
            mode: 'answer',
            intent: 'extract_contacts',
            answer: [
              phones.length ? `Phone / Ext numbers: ${phones.join(' | ')}` : 'Phone numbers: none detected on indexed views.',
              emails.length ? `Emails: ${emails.join(' | ')}` : 'Emails: none detected in visible text (may be on Contacts subpage).',
            ].join('\n'),
            citations: this.#buildCitations(retrieval.chunks).slice(0, 2),
            highlightTarget: null,
            targetUrl: null,
            steps: [],
          };
        }
      }
    }

    // 6. Inside-a-webpage deep exploration (handles typos like "weppage", "understant", "explain this webpage functions")
    if (
      /\b(explore|inspect|summarize|summarise|explain|understand\w*|understant\w*|read|describe)\b.*\b(this\s+)?(web\s*p+a?g+e?|wep+a?g+e?|p+a?g+e?|site|screen|view|functions?)\b/i.test(
        qLower
      ) ||
      /\b(what is (on )?this (web\s*page|weppage|page)|what can i do here|list (all )?(links|buttons|controls|forms|images|videos|pdfs|documents|tables))\b/i.test(
        qLower
      )
    ) {
      if (snapshot) {
        const headings = (snapshot.headings || []).slice(0, 6).map((h) => h.text);
        const elements = snapshot.elements || [];
        const imgs = snapshot.media?.images || [];
        const vids = snapshot.media?.videos || [];
        const docs = snapshot.documents || [];
        const tbls = snapshot.tables || [];
        const firstSection = (snapshot.sections || [])[0]?.content?.slice(0, 220) || '';

        const lines = [
          `Page: ${snapshot.title || currentUrl} (${snapshot.landmarks?.join(', ') || 'main'})`,
          headings.length ? `Sections: ${headings.join(' | ')}` : '',
          firstSection ? `Summary: ${firstSection}${firstSection.length >= 220 ? '...' : ''}` : '',
          `Found ${elements.length} controls, ${imgs.length} images, ${vids.length} videos, ${docs.length} documents, ${tbls.length} tables.`,
        ].filter(Boolean);

      if (/images?/i.test(qLower) && imgs.length) {
        lines.push(`Images: ${imgs.slice(0, 5).map((i) => i.alt || i.src).join('; ')}`);
      }
      if (/videos?/i.test(qLower) && vids.length) {
        lines.push(`Videos: ${vids.slice(0, 5).map((v) => `${v.title} (${v.src})`).join('; ')}`);
      }
      if (/(pdfs?|documents?|files?)/i.test(qLower) && docs.length) {
        lines.push(`Documents: ${docs.slice(0, 5).map((d) => `[${d.ext}] ${d.label}`).join('; ')}`);
      }
      if (/tables?/i.test(qLower) && tbls.length) {
        lines.push(`Tables: ${tbls.slice(0, 4).map((t) => `${t.caption || 'Table'} (${t.headers.join(', ')})`).join('; ')}`);
      }

      const wantKind = /links?/i.test(qLower)
        ? 'link'
        : /buttons?/i.test(qLower)
          ? 'button'
          : /inputs?|forms?/i.test(qLower)
            ? 'input'
            : null;
      const sampleEls = (wantKind ? elements.filter((e) => e.kind === wantKind) : elements).slice(0, 5);
      const steps = sampleEls.map((el, idx) => ({
        id: `step-${idx + 1}`,
        instruction: `Spotlight [${el.kind}] "${el.label}"`,
        actionType: 'highlight',
        targetSelector: el.selector,
        targetLabel: el.label,
        value: null,
        targetUrl: null,
        expectsNavigation: false,
        requiresConfirmation: false,
      }));

      return {
        mode: 'guide',
        intent: 'explore_page',
        answer: lines.join('\n'),
        citations: [],
        highlightTarget: steps[0]
          ? { selector: steps[0].targetSelector, label: steps[0].targetLabel, message: steps[0].instruction }
          : null,
        targetUrl: null,
        steps,
      };
      }
    }

    return null;
  }

  /**
   * Deterministic zero-API-key intent classifier, grounded answer synthesizer,
   * and DOM/cross-page action planner.
   */
  #planLocally({ query, snapshot, retrieval, modePreference, resumePlan }) {
    const qLower = query.toLowerCase().trim();
    const currentUrl = snapshot?.url || '';
    const tokens = retrieval.queryTokens;

    const intentKind = this.#classifyIntent(qLower, modePreference, resumePlan);
    const searchSlot = this.#extractSearchValue(query);
    const fieldValues = this.#extractFieldHints(query);

    const citations = this.#buildCitations(retrieval.chunks);
    const topChunk = retrieval.chunks[0] || null;
    const topLiveEl = retrieval.liveElements[0] || null;
    const bestRemotePage = retrieval.candidatePages.find((p) => p.url !== currentUrl) || null;
    const bestNavEdge = retrieval.navMatches.find((e) => e.source_url === currentUrl) || retrieval.navMatches[0] || null;

    // Case A: User wants action or step-by-step guidance
    if (intentKind === 'act' || intentKind === 'guide') {
      const steps = [];
      let targetUrl = null;

      // Check if user wants to search on the site
      if (searchSlot) {
        const searchInput = (snapshot?.elements || []).find(
          (el) =>
            el.kind === 'input' &&
            (el.type === 'search' ||
              /search|query|find|filter/i.test(`${el.label} ${el.name} ${el.placeholder}`))
        );
        if (searchInput) {
          steps.push({
            id: 'step-1',
            instruction: `Enter "${searchSlot}" into ${searchInput.label || 'the search box'}.`,
            actionType: 'type',
            targetSelector: searchInput.selector,
            targetLabel: searchInput.label,
            value: searchSlot,
            targetUrl: null,
            expectsNavigation: false,
            requiresConfirmation: false,
          });
          const submitBtn = (snapshot?.elements || []).find(
            (el) =>
              (el.kind === 'button' || el.type === 'submit') &&
              el.landmark === searchInput.landmark &&
              /search|go|find|submit|filter/i.test(`${el.label} ${el.type}`)
          );
          if (submitBtn) {
            steps.push({
              id: 'step-2',
              instruction: `Click "${submitBtn.label}" to view matching results.`,
              actionType: 'click',
              targetSelector: submitBtn.selector,
              targetLabel: submitBtn.label,
              value: null,
              targetUrl: null,
              expectsNavigation: false,
              requiresConfirmation: false,
            });
          }
        }
      }

      // Check if there are direct interactive element matches on the current page
      if (steps.length === 0 && topLiveEl && topLiveEl.matchScore >= 0.45) {
        const matchedInputs = retrieval.liveElements.filter((el) => el.kind === 'input' || el.kind === 'select');

        if (matchedInputs.length > 0 && fieldValues.length > 0) {
          matchedInputs.slice(0, 3).forEach((inp, idx) => {
            const val = fieldValues[idx] || fieldValues[0];
            steps.push({
              id: `step-${steps.length + 1}`,
              instruction:
                inp.kind === 'select'
                  ? `Select an option in "${inp.label}".`
                  : `Fill "${inp.label}"${val ? ` with "${val}"` : ''}.`,
              actionType: inp.kind === 'select' ? 'select' : 'type',
              targetSelector: inp.selector,
              targetLabel: inp.label,
              value: val || null,
              targetUrl: null,
              expectsNavigation: false,
              requiresConfirmation: false,
            });
          });
        }

        const primaryEl =
          retrieval.liveElements.find((e) => e.kind === 'link' || e.kind === 'button') || topLiveEl;

        const isLinkNav = primaryEl.kind === 'link' && primaryEl.href && !primaryEl.href.startsWith('#');
        const isSensitive = SENSITIVE_KEYWORDS.some((kw) =>
          `${primaryEl.label} ${qLower}`.includes(kw)
        );

        steps.push({
          id: `step-${steps.length + 1}`,
          instruction:
            primaryEl.kind === 'input'
              ? `Focus and enter your details in "${primaryEl.label}".`
              : `${intentKind === 'act' ? 'Click' : 'Select'} "${primaryEl.label}".`,
          actionType:
            primaryEl.kind === 'input'
              ? 'highlight'
              : intentKind === 'act'
                ? 'click'
                : 'highlight',
          targetSelector: primaryEl.selector,
          targetLabel: primaryEl.label,
          value: null,
          targetUrl: isLinkNav ? primaryEl.href : null,
          expectsNavigation: Boolean(isLinkNav),
          requiresConfirmation: isSensitive && intentKind === 'act',
        });

        if (isLinkNav) targetUrl = primaryEl.href;
      }

      // If no strong local control matched, check if another page on the website matches better!
      if (steps.length === 0 && (bestRemotePage || bestNavEdge)) {
        const destUrl = bestRemotePage?.url || bestNavEdge?.target_url;
        const destTitle = bestRemotePage?.title || bestNavEdge?.label || destUrl;

        // See if there's an actual link on the current page leading to destUrl
        const onPageNavLink = (snapshot?.elements || []).find(
          (el) => el.kind === 'link' && el.href && normalizeUrlCompare(el.href) === normalizeUrlCompare(destUrl)
        );

        targetUrl = destUrl;
        steps.push({
          id: 'step-1',
          instruction: onPageNavLink
            ? `Click "${onPageNavLink.label}" to open ${destTitle}.`
            : `Navigate to ${destTitle} (${new URL(destUrl).pathname}).`,
          actionType: intentKind === 'act' ? (onPageNavLink ? 'click' : 'navigate') : onPageNavLink ? 'highlight' : 'navigate',
          targetSelector: onPageNavLink?.selector || null,
          targetLabel: onPageNavLink?.label || destTitle,
          value: null,
          targetUrl: destUrl,
          expectsNavigation: true,
          requiresConfirmation: false,
        });

        if (bestRemotePage?.matchingElements?.length > 0) {
          const remoteEl = bestRemotePage.matchingElements[0];
          steps.push({
            id: 'step-2',
            instruction: `On ${destTitle}, use "${remoteEl.label}".`,
            actionType: 'highlight',
            targetSelector: remoteEl.selector,
            targetLabel: remoteEl.label,
            value: null,
            targetUrl: destUrl,
            expectsNavigation: false,
            requiresConfirmation: false,
          });
        }
      }

      // Fallback: highlight the best matching heading/section on current page
      if (steps.length === 0 && topChunk?.selectorHint) {
        steps.push({
          id: 'step-1',
          instruction: `Scroll to the "${topChunk.heading}" section on this page.`,
          actionType: 'scroll',
          targetSelector: topChunk.selectorHint,
          targetLabel: topChunk.heading,
          value: null,
          targetUrl: null,
          expectsNavigation: false,
          requiresConfirmation: false,
        });
      }

      if (steps.length > 0) {
        const mode = intentKind === 'act' ? 'act' : 'guide';
        const answerParts = [];
        if (mode === 'act') {
          answerParts.push(`Ready to ${steps[0].instruction.charAt(0).toLowerCase() + steps[0].instruction.slice(1)}`);
        } else {
          answerParts.push(`Here is how to do that on this site:`);
          if (topChunk && topChunk.score > 0.25) {
            answerParts.push(extractRelevantSnippet(topChunk.content, tokens, 220));
          }
        }

        return {
          mode,
          intent: mode === 'act' ? 'execute_task' : 'step_by_step_guidance',
          answer: answerParts.join(' '),
          citations,
          highlightTarget: steps[0].targetSelector
            ? {
                selector: steps[0].targetSelector,
                label: steps[0].targetLabel || 'Target element',
                message: steps[0].instruction,
              }
            : null,
          targetUrl,
          steps,
        };
      }
    }

    // Case B: Grounded Question Answering
    if (retrieval.chunks.length > 0) {
      const top = retrieval.chunks[0];
      const supporting = retrieval.chunks.slice(0, 2);
      const summary = supporting
        .map((c) => {
          const snippet = extractRelevantSnippet(c.content, tokens, 280);
          return `${c.heading && c.heading !== c.title ? `[${c.heading}] ` : ''}${snippet}`;
        })
        .join('\n\n');

      const highlightTarget =
        top.url === currentUrl && (topLiveEl?.selector || top.selectorHint)
          ? {
              selector: topLiveEl?.selector || top.selectorHint,
              label: topLiveEl?.label || top.heading,
              message: `Found on this page under "${top.heading}"`,
            }
          : null;

      const steps = [];
      if (top.url && top.url !== currentUrl) {
        const navLink = (snapshot?.elements || []).find(
          (el) => el.kind === 'link' && el.href && normalizeUrlCompare(el.href) === normalizeUrlCompare(top.url)
        );
        steps.push({
          id: 'step-1',
          instruction: `Open "${top.title || new URL(top.url).pathname}" to view the full ${top.heading} details.`,
          actionType: navLink ? 'highlight' : 'navigate',
          targetSelector: navLink?.selector || null,
          targetLabel: navLink?.label || top.title,
          value: null,
          targetUrl: top.url,
          expectsNavigation: true,
          requiresConfirmation: false,
        });
      }

      return {
        mode: 'answer',
        intent: 'grounded_qa',
        answer: summary,
        citations,
        highlightTarget,
        targetUrl: top.url !== currentUrl ? top.url : null,
        steps,
      };
    }

    // Case C: Nothing matched strongly -> offer site map overview instead of hallucinating
    const availablePages = retrieval.siteMapSummary
      .slice(0, 5)
      .map((p) => `${p.title} (${p.path})`)
      .join(', ');

    return {
      mode: 'clarify',
      intent: 'out_of_scope_or_ambiguous',
      answer: availablePages
        ? `I could not find an exact match in the indexed pages for "${query}". Available sections on this site include: ${availablePages}. Could you rephrase or pick one of these areas?`
        : `I do not have enough indexed content from this website yet to answer "${query}" accurately. Try indexing the site first or navigating to a relevant page.`,
      citations: [],
      highlightTarget: null,
      targetUrl: null,
      steps: [],
    };
  }

  #classifyIntent(qLower, modePreference, resumePlan) {
    if (resumePlan) return 'act';
    if (modePreference === 'guide') return 'guide';
    if (modePreference === 'act') return 'act';
    if (modePreference === 'answer') return 'answer';

    const stripped = qLower
      .replace(/^(?:hey|hi|bro|please|pls|can\s+(?:you|u)|could\s+(?:you|u)|would\s+(?:you|u))\s+/i, '')
      .trim();

    if (
      /^(go to|open|navigate|take me|bring me|search for|filter|find me|add |book |fill |click |press |tap |select |submit )/i.test(
        stripped
      ) ||
      /\b(take me to|go to|open the|navigate to|fill out|search for)\b/i.test(stripped)
    ) {
      return 'act';
    }

    if (
      /^(how do i|how to|where is|where can i|show me|guide me|walk me through|steps to)/i.test(
        stripped
      ) ||
      /\b(where do i|how can i|which button|where to)\b/i.test(stripped)
    ) {
      return 'guide';
    }

    return 'answer';
  }

  #extractSearchValue(query) {
    const m = query.match(/(?:search(?: for)?|find|look up|filter(?: by)?)\s+["']?([^"']+)["']?$/i);
    if (m && m[1]) {
      const val = m[1].replace(/\b(on this page|here|please)\b/gi, '').trim();
      if (val.length >= 2 && val.length <= 60) return val;
    }
    return '';
  }

  #extractFieldHints(query) {
    const quoted = [];
    const re = /"([^"]+)"|'([^']+)'/g;
    let m;
    while ((m = re.exec(query)) !== null) {
      quoted.push(m[1] || m[2]);
    }
    return quoted;
  }

  #buildCitations(chunks) {
    const seen = new Set();
    const out = [];
    for (const c of chunks.slice(0, 4)) {
      const key = `${c.url}|${c.heading}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        title: c.title || c.url,
        url: c.url,
        heading: c.heading || 'Overview',
        snippet: c.content.slice(0, 180),
      });
    }
    return out;
  }

  /**
   * Ensure selectors emitted by either LLM or local planner actually exist on the current page.
   */
  #verifyPlanAgainstSnapshot(plan, snapshot, retrieval) {
    if (!snapshot || !Array.isArray(snapshot.elements)) return plan;

    const validSelectors = new Set([
      ...snapshot.elements.map((e) => e.selector),
      ...(snapshot.headings || []).map((h) => h.selector),
      ...(snapshot.sections || []).map((s) => s.selector),
    ]);

    const repairSelector = (selector, label) => {
      if (selector && validSelectors.has(selector)) return selector;
      if (!label) return null;
      const tokens = tokenize(label);
      const match = snapshot.elements
        .map((el) => ({
          el,
          score: scoreTextMatch(tokens, label, `${el.label} ${el.name} ${el.placeholder || ''}`),
        }))
        .sort((a, b) => b.score - a.score)[0];
      return match && match.score > 0.35 ? match.el.selector : null;
    };

    const steps = (plan.steps || []).map((step) => {
      if (step.expectsNavigation && step.targetUrl && step.targetUrl !== snapshot.url && !step.targetSelector) {
        return step;
      }
      // Don't strip remote selectors on step 2+ after a navigation step
      const stepIdx = (plan.steps || []).indexOf(step);
      const followsNav = (plan.steps || []).slice(0, stepIdx).some((s) => s.expectsNavigation);
      if (followsNav) return step;

      const verifiedSel = repairSelector(step.targetSelector, step.targetLabel);
      return {
        ...step,
        targetSelector: verifiedSel,
      };
    });

    let highlightTarget = plan.highlightTarget || null;
    if (highlightTarget) {
      const repaired = repairSelector(highlightTarget.selector, highlightTarget.label);
      highlightTarget = repaired ? { ...highlightTarget, selector: repaired } : null;
    }

    return { ...plan, steps, highlightTarget };
  }
}

/**
 * Pick the highest-scoring 1-2 sentences from a chunk matching the query tokens.
 */
function extractRelevantSnippet(content, queryTokens, maxLen = 260) {
  const sentences = content.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length <= 1) return content.slice(0, maxLen);

  const scored = sentences.map((s, idx) => ({
    s,
    idx,
    score: scoreTextMatch(queryTokens, '', s),
  }));
  scored.sort((a, b) => b.score - a.score);

  const top = scored.slice(0, 2).sort((a, b) => a.idx - b.idx);
  const combined = top.map((x) => x.s).join(' ');
  return combined.length <= maxLen ? combined : combined.slice(0, maxLen - 3) + '...';
}

function normalizeUrlCompare(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return url;
  }
}
