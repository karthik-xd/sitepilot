import net from 'node:net';
import { parseHtmlDocument } from './html-parser.js';

/**
 * Derive a stable filesystem/DB-safe site identifier from a URL origin.
 */
export function deriveSiteId(urlOrOrigin) {
  const u = new URL(urlOrOrigin);
  return u.host.toLowerCase().replace(/[^a-z0-9.-]/g, '_');
}

/**
 * Basic SSRF guard: blocks cloud metadata & private ranges unless explicitly allowed.
 */
export function assertSafeCrawlUrl(rawUrl, allowPrivate = false) {
  const u = new URL(rawUrl);
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error(`Unsupported protocol: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    throw new Error(`Blocked metadata host: ${host}`);
  }
  if (!allowPrivate) {
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      throw new Error(`Private host blocked: ${host}`);
    }
    if (net.isIPv4(host)) {
      const [a, b] = host.split('.').map(Number);
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127) {
        throw new Error(`Private IPv4 blocked: ${host}`);
      }
    }
  }
  return u;
}

/**
 * Universal BFS website crawler. Discovers sitemap.xml & internal links,
 * respects robots.txt Disallow paths, parses structure & chunks, and writes to SQLite.
 */
export class SiteCrawler {
  constructor(store, config) {
    this.store = store;
    this.config = config;
  }

  async crawlSite(startUrl, options = {}) {
    const start = assertSafeCrawlUrl(startUrl, this.config.allowPrivateCrawl);
    const origin = start.origin;
    const siteId = options.siteId || deriveSiteId(origin);
    const maxPages = Math.min(Number(options.maxPages ?? this.config.crawlMaxPages), 100);
    const maxDepth = Math.min(Number(options.maxDepth ?? this.config.crawlMaxDepth), 5);
    const pathPrefix = options.pathPrefix || '';

    const disallowedPrefixes = await this.#fetchRobotsDisallow(origin);
    const sitemapSeeds = await this.#fetchSitemapUrls(origin, pathPrefix);

    const queue = [{ url: this.#normalizeUrl(start.toString()), depth: 0 }];
    for (const seed of sitemapSeeds.slice(0, maxPages)) {
      queue.push({ url: seed, depth: 1 });
    }

    const visited = new Set();
    const indexedPages = [];
    const errors = [];
    const onPage = typeof options.onPage === 'function' ? options.onPage : null;
    const signal = options.signal || null;

    while (queue.length > 0 && indexedPages.length < maxPages) {
      if (signal?.aborted) break;
      const { url, depth } = queue.shift();
      if (!url || visited.has(url)) continue;
      visited.add(url);

      const u = new URL(url);
      if (u.origin !== origin) continue;
      if (pathPrefix && !u.pathname.startsWith(pathPrefix)) continue;
      if (this.#isDisallowed(u.pathname, disallowedPrefixes)) continue;

      try {
        const html = await this.#fetchHtml(url);
        if (!html) continue;

        const parsed = parseHtmlDocument(html, url);
        this.store.upsertPage({
          siteId,
          origin,
          url: parsed.url,
          path: parsed.path,
          title: parsed.title,
          description: parsed.description,
          headings: parsed.headings,
          landmarks: parsed.landmarks,
          elements: parsed.elements,
          media: parsed.media,
          documents: parsed.documents,
          tables: parsed.tables,
          metadata: parsed.metadata,
          textContent: parsed.textContent,
          chunks: parsed.chunks,
          navEdges: parsed.navEdges,
          contentHash: parsed.contentHash,
          sourceType: 'crawl',
        });

        const pageSummary = {
          url: parsed.url,
          title: parsed.title,
          chunks: parsed.chunks.length,
          elements: parsed.elements.length,
          images: parsed.media.images.length,
          videos: parsed.media.videos.length,
          documents: parsed.documents.length,
          tables: parsed.tables.length,
        };
        indexedPages.push(pageSummary);
        if (onPage) onPage({ page: pageSummary, parsed, pagesDone: indexedPages.length, queued: queue.length });

        if (depth < maxDepth) {
          for (const nextUrl of parsed.internalLinks) {
            const norm = this.#normalizeUrl(nextUrl);
            if (!visited.has(norm)) {
              queue.push({ url: norm, depth: depth + 1 });
            }
          }
        }
      } catch (err) {
        errors.push({ url, error: err.message });
      }
    }

    return {
      siteId,
      origin,
      pagesIndexed: indexedPages.length,
      pages: indexedPages,
      errors,
    };
  }

  #normalizeUrl(raw) {
    const u = new URL(raw);
    u.hash = '';
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  }

  #isDisallowed(pathname, prefixes) {
    return prefixes.some((p) => p && pathname.startsWith(p));
  }

  async #fetchText(url, timeoutMs = this.config.crawlTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'SitePilot-Indexer/1.0 (+universal-assistant)' },
      });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async #fetchHtml(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.crawlTimeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'SitePilot-Indexer/1.0 (+universal-assistant)',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
      if (!res.ok) return null;
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) return null;
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  async #fetchRobotsDisallow(origin) {
    const txt = await this.#fetchText(`${origin}/robots.txt`, 2500);
    if (!txt) return [];
    const lines = txt.split(/\r?\n/);
    let applies = false;
    const disallowed = [];
    for (const rawLine of lines) {
      const line = rawLine.split('#')[0].trim();
      if (!line) continue;
      const [key, ...rest] = line.split(':');
      const val = rest.join(':').trim();
      if (key.toLowerCase() === 'user-agent') {
        applies = val === '*' || val.toLowerCase().includes('sitepilot');
      } else if (applies && key.toLowerCase() === 'disallow' && val) {
        disallowed.push(val);
      }
    }
    return disallowed;
  }

  async #fetchSitemapUrls(origin, pathPrefix = '') {
    const xml = await this.#fetchText(`${origin}/sitemap.xml`, 2500);
    if (!xml) return [];
    const locs = [];
    const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
      try {
        const u = new URL(m[1]);
        if (u.origin === origin && (!pathPrefix || u.pathname.startsWith(pathPrefix))) {
          locs.push(this.#normalizeUrl(u.toString()));
        }
      } catch {
        // Ignore invalid URL entries in sitemap
      }
    }
    return locs;
  }
}
