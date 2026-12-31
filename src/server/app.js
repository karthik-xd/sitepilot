import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { IntentPlanner } from '../agent/intent-planner.js';
import { loadConfig } from '../config.js';
import { BackgroundJobManager } from '../crawler/job-manager.js';
import { SiteCrawler, assertSafeCrawlUrl, deriveSiteId } from '../crawler/site-crawler.js';
import { LlmProvider } from '../llm/provider.js';
import { HybridRetriever } from '../retrieval/retriever.js';
import { SiteKnowledgeStore } from '../storage/db.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/**
 * Create the SitePilot HTTP application, API handlers, and static demo/widget server.
 */
export function createApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const store = new SiteKnowledgeStore(config.dbPath);
  const crawler = new SiteCrawler(store, config);
  const retriever = new HybridRetriever(store);
  const llmProvider = new LlmProvider(config);
  const planner = new IntentPlanner({ retriever, llmProvider, store });
  const jobManager = new BackgroundJobManager({ crawler, planner, store, config });

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;

    try {
      // API Routes
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          provider: llmProvider.isRemoteEnabled() ? llmProvider.activeProvider : 'local-grounded',
          model: config.llmModel,
          sitesCount: store.listSites().length,
        });
      }

      if (pathname === '/api/server-info' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'SitePilot Universal AI Server',
          baseUrl: `http://${config.host}:${config.port}`,
          host: config.host,
          port: config.port,
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.arch()}`,
          nodeVersion: process.version,
          uptimeSec: Math.round(process.uptime()),
          dbPath: config.dbPath,
          provider: llmProvider.isRemoteEnabled() ? llmProvider.activeProvider : 'local-grounded',
          model: config.llmModel,
          sitesCount: store.listSites().length,
        });
      }

      if (pathname === '/api/inspect-target' && req.method === 'GET') {
        const targetRaw = reqUrl.searchParams.get('url');
        if (!targetRaw) return sendJson(res, 400, { error: 'Missing required query param: url' });
        const info = await inspectTargetServer(targetRaw, config.allowPrivateCrawl);
        return sendJson(res, 200, info);
      }

      if (pathname === '/api/sites' && req.method === 'GET') {
        return sendJson(res, 200, { sites: store.listSites() });
      }

      if (pathname === '/api/sites/index' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.url) return sendJson(res, 400, { error: 'Missing required field: url' });
        if (body.async) {
          const job = jobManager.startBackgroundCrawl({
            url: body.url,
            siteId: body.siteId,
            maxPages: body.maxPages,
            maxDepth: body.maxDepth,
            pathPrefix: body.pathPrefix,
            reason: 'manual_async',
          });
          return sendJson(res, 202, { ok: true, job });
        }
        const result = await crawler.crawlSite(body.url, {
          siteId: body.siteId,
          maxPages: body.maxPages,
          maxDepth: body.maxDepth,
          pathPrefix: body.pathPrefix,
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/sites/ingest-dom' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const snap = body.snapshot;
        if (!snap || !snap.url) {
          return sendJson(res, 400, { error: 'Missing snapshot.url' });
        }
        const siteId = body.siteId || deriveSiteId(snap.origin || snap.url);
        const { pageId, chunksStored } = upsertSnapshotPage(store, siteId, snap);

        // Auto-queue quiet background crawl when visiting a new site with < 2 crawled pages
        let backgroundJob = null;
        if (body.autoBackgroundCrawl !== false && !snap.url.includes('/demo/')) {
          const crawledCount = store.getSitePages(siteId).filter((p) => p.source_type === 'crawl').length;
          if (crawledCount === 0) {
            try {
              backgroundJob = jobManager.startBackgroundCrawl({
                url: snap.url,
                siteId,
                maxPages: 12,
                maxDepth: 2,
                reason: 'auto_visit_bg',
              });
            } catch {
              backgroundJob = null;
            }
          }
        }

        return sendJson(res, 200, { ok: true, siteId, pageId, chunksStored, backgroundJob });
      }

      // Background Scraping & Command Queue API
      if (pathname === '/api/jobs' && req.method === 'GET') {
        return sendJson(res, 200, { jobs: jobManager.listJobs() });
      }

      if (pathname === '/api/jobs/crawl' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.url) return sendJson(res, 400, { error: 'Missing required field: url' });
        const job = jobManager.startBackgroundCrawl({
          url: body.url,
          siteId: body.siteId,
          maxPages: body.maxPages || 15,
          maxDepth: body.maxDepth || 2,
          pathPrefix: body.pathPrefix || '',
          reason: body.reason || 'api_crawl',
        });
        return sendJson(res, 202, { ok: true, job });
      }

      if (pathname === '/api/jobs/command' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.query) return sendJson(res, 400, { error: 'Missing required field: query' });
        const job = jobManager.startBackgroundCommand({
          siteId: body.siteId,
          query: body.query,
          url: body.url || '',
          maxPages: body.maxPages || 10,
        });
        return sendJson(res, 202, { ok: true, job });
      }

      const jobGetMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobGetMatch && req.method === 'GET') {
        const job = jobManager.getJob(decodeURIComponent(jobGetMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        return sendJson(res, 200, { ok: true, job });
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (jobCancelMatch && req.method === 'POST') {
        const job = jobManager.cancelJob(decodeURIComponent(jobCancelMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        return sendJson(res, 200, { ok: true, job });
      }

      const graphMatch = pathname.match(/^\/api\/sites\/([^/]+)\/graph$/);
      if (graphMatch && req.method === 'GET') {
        const siteId = decodeURIComponent(graphMatch[1]);
        return sendJson(res, 200, store.getSiteGraph(siteId));
      }

      const pagesMatch = pathname.match(/^\/api\/sites\/([^/]+)\/pages$/);
      if (pagesMatch && req.method === 'GET') {
        const siteId = decodeURIComponent(pagesMatch[1]);
        return sendJson(res, 200, { siteId, pages: store.getSitePages(siteId) });
      }

      const deleteMatch = pathname.match(/^\/api\/sites\/([^/]+)$/);
      if (deleteMatch && req.method === 'DELETE') {
        const siteId = decodeURIComponent(deleteMatch[1]);
        store.deleteSite(siteId);
        return sendJson(res, 200, { ok: true, siteId });
      }

      if (pathname === '/api/assist' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const query = String(body.query || '').trim();
        const resumePlan = Boolean(body.resumePlan);
        if (!query && !resumePlan) {
          return sendJson(res, 400, { error: 'Missing required field: query' });
        }

        const snapshot = body.snapshot || null;
        const siteId =
          body.siteId ||
          (snapshot?.origin ? deriveSiteId(snapshot.origin) : 'default');
        const sessionId = body.sessionId || 'default-session';

        // Ensure current page snapshot is freshly indexed before planning
        if (snapshot?.url && Array.isArray(snapshot.sections)) {
          upsertSnapshotPage(store, siteId, snapshot);
        }

        const result = await planner.plan({
          siteId,
          sessionId,
          query,
          snapshot,
          modePreference: body.modePreference || 'auto',
          resumePlan,
        });

        return sendJson(res, 200, result);
      }

      // Static routes: widget, console, and multi-site demos
      if (pathname === '/widget/sitepilot.js') {
        return serveFile(res, path.join(config.rootDir, 'widget', 'sitepilot.js'));
      }

      if (pathname === '/' || pathname === '/console' || pathname === '/console/') {
        return serveFile(res, path.join(config.rootDir, 'console', 'index.html'));
      }

      if (pathname.startsWith('/demo/')) {
        const rel = pathname.replace(/^\/demo\//, '');
        const safePath = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
        let targetFile = path.join(config.rootDir, 'demo', safePath);
        if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
          targetFile = path.join(targetFile, 'index.html');
        } else if (!path.extname(targetFile) && fs.existsSync(targetFile + '.html')) {
          targetFile += '.html';
        }
        return serveFile(res, targetFile);
      }

      sendJson(res, 404, { error: 'Not found', path: pathname });
    } catch (err) {
      console.error('[SitePilot Server Error]', err);
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });

  return {
    server,
    store,
    crawler,
    retriever,
    planner,
    jobManager,
    config,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}

function upsertSnapshotPage(store, siteId, snap) {
  const chunks = (snap.sections || []).map((s) => ({
    heading: s.heading || snap.title || 'Section',
    landmark: s.landmark || 'main',
    content: s.content || '',
    selectorHint: s.selector || '',
  }));
  const media = snap.media || { images: [], videos: [], audio: [] };
  const documents = snap.documents || [];
  const tables = snap.tables || [];
  const metadata = snap.metadata || {};

  if (media.images?.length) {
    const alts = media.images.map((i) => i.alt).filter(Boolean).join('; ');
    if (alts) {
      chunks.push({ heading: 'Images & Visual Media', landmark: 'main', content: `Page images: ${alts}`.slice(0, 900), selectorHint: 'img' });
    }
  }
  if (media.videos?.length) {
    chunks.push({
      heading: 'Videos',
      landmark: 'main',
      content: `Videos on this page: ${media.videos.map((v) => `${v.title} (${v.src})`).join('; ')}`.slice(0, 900),
      selectorHint: 'video, iframe',
    });
  }
  if (documents.length) {
    chunks.push({
      heading: 'Downloadable Documents',
      landmark: 'main',
      content: `Documents available: ${documents.map((d) => `${d.label} [${(d.ext || '').toUpperCase()}]`).join('; ')}`.slice(0, 900),
      selectorHint: 'a',
    });
  }

  const fullText = chunks.map((c) => `${c.heading}: ${c.content}`).join('\n');
  const contentHash = crypto
    .createHash('sha256')
    .update(fullText + JSON.stringify(snap.elements || []) + JSON.stringify(media) + JSON.stringify(documents))
    .digest('hex');

  const pageId = store.upsertPage({
    siteId,
    origin: snap.origin || new URL(snap.url).origin,
    url: snap.url,
    path: snap.path || new URL(snap.url).pathname,
    title: snap.title || '',
    description: snap.description || '',
    headings: snap.headings || [],
    landmarks: snap.landmarks || [],
    elements: snap.elements || [],
    media,
    documents,
    tables,
    metadata,
    textContent: fullText.slice(0, 30000),
    chunks,
    navEdges: snap.navEdges || [],
    contentHash,
    sourceType: 'live_dom',
  });

  return { pageId, chunksStored: chunks.length };
}

async function inspectTargetServer(rawUrl, allowPrivate) {
  const u = assertSafeCrawlUrl(rawUrl, allowPrivate);
  const hostname = u.hostname;
  let ip = hostname;
  let family = net.isIP(hostname) || 4;
  try {
    if (!net.isIP(hostname)) {
      const resolved = await dns
        .lookup(hostname, { family: 4 })
        .catch(() => dns.lookup(hostname));
      ip = resolved.address;
      family = resolved.family;
    }
  } catch {
    ip = 'unresolved';
  }

  const isLocal =
    hostname === 'localhost' ||
    ip === '127.0.0.1' ||
    ip === '::1' ||
    /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip);

  let geo = null;
  if (!isLocal && ip !== 'unresolved') {
    try {
      const geoRes = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (geoRes.ok) {
        const g = await geoRes.json();
        if (g && g.success !== false) {
          geo = {
            country: g.country || '',
            region: g.region || '',
            city: g.city || '',
            isp: g.connection?.isp || g.connection?.org || '',
            asn: g.connection?.asn || '',
          };
        }
      }
    } catch {
      geo = null;
    }
  }

  let httpStatus = null;
  const headers = {};
  let robotsFound = false;
  let sitemapFound = false;

  try {
    const res = await fetch(u.toString(), { method: 'HEAD', signal: AbortSignal.timeout(3500) });
    httpStatus = res.status;
    for (const key of ['server', 'x-powered-by', 'content-type', 'cf-ray', 'via', 'cache-control']) {
      const v = res.headers.get(key);
      if (v) headers[key] = v;
    }
  } catch {
    httpStatus = null;
  }

  try {
    const r = await fetch(`${u.origin}/robots.txt`, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    robotsFound = r.ok;
  } catch {}
  try {
    const s = await fetch(`${u.origin}/sitemap.xml`, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    sitemapFound = s.ok;
  } catch {}

  return {
    ok: true,
    url: u.toString(),
    origin: u.origin,
    hostname,
    port: u.port || (u.protocol === 'https:' ? '443' : '80'),
    protocol: u.protocol.replace(':', ''),
    ip,
    ipFamily: `IPv${family}`,
    isLocal,
    location: isLocal
      ? { label: `Local machine (${os.hostname()})`, country: 'Local', city: '127.0.0.1 / Loopback' }
      : geo || { label: 'Remote host (geolocation unavailable offline)' },
    httpStatus,
    headers,
    robotsFound,
    sitemapFound,
  };
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return sendJson(res, 404, { error: 'File not found' });
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}
