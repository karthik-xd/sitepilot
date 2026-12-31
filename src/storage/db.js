import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Persistent SQLite store for indexed websites, chunked content (FTS5),
 * navigation graph edges, and cross-page assistant sessions.
 */
export class SiteKnowledgeStore {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (
        site_id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        name TEXT,
        last_crawled_at TEXT,
        page_count INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        url TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT DEFAULT '',
        description TEXT DEFAULT '',
        headings_json TEXT DEFAULT '[]',
        landmarks_json TEXT DEFAULT '[]',
        elements_json TEXT DEFAULT '[]',
        media_json TEXT DEFAULT '{"images":[],"videos":[],"audio":[]}',
        documents_json TEXT DEFAULT '[]',
        tables_json TEXT DEFAULT '[]',
        metadata_json TEXT DEFAULT '{}',
        text_content TEXT DEFAULT '',
        content_hash TEXT DEFAULT '',
        source_type TEXT DEFAULT 'crawl',
        updated_at TEXT NOT NULL,
        UNIQUE(site_id, url),
        FOREIGN KEY(site_id) REFERENCES sites(site_id) ON DELETE CASCADE
      );
    `);

    // Safe migration for existing SQLite databases created before multi-type extraction.
    const cols = new Set(
      this.db.prepare('PRAGMA table_info(pages)').all().map((c) => c.name)
    );
    const migrations = [
      ['media_json', `TEXT DEFAULT '{"images":[],"videos":[],"audio":[]}'`],
      ['documents_json', `TEXT DEFAULT '[]'`],
      ['tables_json', `TEXT DEFAULT '[]'`],
      ['metadata_json', `TEXT DEFAULT '{}'`],
    ];
    for (const [col, def] of migrations) {
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE pages ADD COLUMN ${col} ${def};`);
      }
    }

    this.db.exec(`

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        page_id INTEGER NOT NULL,
        url TEXT NOT NULL,
        title TEXT DEFAULT '',
        heading TEXT DEFAULT '',
        landmark TEXT DEFAULT '',
        content TEXT NOT NULL,
        selector_hint TEXT DEFAULT '',
        embedding_json TEXT,
        FOREIGN KEY(site_id) REFERENCES sites(site_id) ON DELETE CASCADE,
        FOREIGN KEY(page_id) REFERENCES pages(id) ON DELETE CASCADE
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        site_id UNINDEXED,
        url UNINDEXED,
        title,
        heading,
        content,
        content='chunks',
        content_rowid='id',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, site_id, url, title, heading, content)
        VALUES (new.id, new.site_id, new.url, new.title, new.heading, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, site_id, url, title, heading, content)
        VALUES ('delete', old.id, old.site_id, old.url, old.title, old.heading, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, site_id, url, title, heading, content)
        VALUES ('delete', old.id, old.site_id, old.url, old.title, old.heading, old.content);
        INSERT INTO chunks_fts(rowid, site_id, url, title, heading, content)
        VALUES (new.id, new.site_id, new.url, new.title, new.heading, new.content);
      END;

      CREATE TABLE IF NOT EXISTS nav_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        target_url TEXT NOT NULL,
        label TEXT DEFAULT '',
        selector TEXT DEFAULT '',
        edge_type TEXT DEFAULT 'link',
        UNIQUE(site_id, source_url, target_url, label),
        FOREIGN KEY(site_id) REFERENCES sites(site_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        history_json TEXT DEFAULT '[]',
        active_plan_json TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Create or update a site registration.
   */
  upsertSite({ siteId, origin, name }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sites (site_id, origin, name, last_crawled_at, page_count)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(site_id) DO UPDATE SET
           origin = excluded.origin,
           name = COALESCE(NULLIF(excluded.name, ''), sites.name),
           last_crawled_at = excluded.last_crawled_at`
      )
      .run(siteId, origin, name || siteId, now);
  }

  /**
   * Store or refresh a parsed page, its searchable chunks, and outbound nav edges.
   */
  upsertPage({
    siteId,
    origin,
    url,
    path: pagePath,
    title,
    description,
    headings = [],
    landmarks = [],
    elements = [],
    media = { images: [], videos: [], audio: [] },
    documents = [],
    tables = [],
    metadata = {},
    textContent = '',
    chunks = [],
    navEdges = [],
    contentHash = '',
    sourceType = 'crawl',
  }) {
    const now = new Date().toISOString();
    this.upsertSite({ siteId, origin, name: origin });

    const existing = this.db
      .prepare('SELECT id, content_hash, source_type FROM pages WHERE site_id = ? AND url = ?')
      .get(siteId, url);

    if (
      existing &&
      contentHash &&
      existing.content_hash === contentHash &&
      !(existing.source_type === 'crawl' && sourceType === 'live_dom')
    ) {
      return existing.id;
    }

    let pageId;
    if (existing) {
      pageId = existing.id;
      this.db
        .prepare(
          `UPDATE pages SET
             path = ?, title = ?, description = ?, headings_json = ?,
             landmarks_json = ?, elements_json = ?, media_json = ?,
             documents_json = ?, tables_json = ?, metadata_json = ?,
             text_content = ?, content_hash = ?, source_type = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          pagePath,
          title || '',
          description || '',
          JSON.stringify(headings),
          JSON.stringify(landmarks),
          JSON.stringify(elements),
          JSON.stringify(media),
          JSON.stringify(documents),
          JSON.stringify(tables),
          JSON.stringify(metadata),
          textContent,
          contentHash,
          sourceType,
          now,
          pageId
        );
      this.db.prepare('DELETE FROM chunks WHERE page_id = ?').run(pageId);
    } else {
      const res = this.db
        .prepare(
          `INSERT INTO pages (
             site_id, url, path, title, description, headings_json,
             landmarks_json, elements_json, media_json, documents_json,
             tables_json, metadata_json, text_content, content_hash,
             source_type, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          siteId,
          url,
          pagePath,
          title || '',
          description || '',
          JSON.stringify(headings),
          JSON.stringify(landmarks),
          JSON.stringify(elements),
          JSON.stringify(media),
          JSON.stringify(documents),
          JSON.stringify(tables),
          JSON.stringify(metadata),
          textContent,
          contentHash,
          sourceType,
          now
        );
      pageId = Number(res.lastInsertRowid);
    }

    const insertChunk = this.db.prepare(
      `INSERT INTO chunks (site_id, page_id, url, title, heading, landmark, content, selector_hint, embedding_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const chunk of chunks) {
      if (!chunk.content || !chunk.content.trim()) continue;
      insertChunk.run(
        siteId,
        pageId,
        url,
        title || '',
        chunk.heading || '',
        chunk.landmark || '',
        chunk.content.trim(),
        chunk.selectorHint || '',
        chunk.embedding ? JSON.stringify(chunk.embedding) : null
      );
    }

    if (navEdges.length > 0) {
      this.db.prepare('DELETE FROM nav_edges WHERE site_id = ? AND source_url = ?').run(siteId, url);
      const insertEdge = this.db.prepare(
        `INSERT OR IGNORE INTO nav_edges (site_id, source_url, target_url, label, selector, edge_type)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const edge of navEdges) {
        insertEdge.run(
          siteId,
          url,
          edge.targetUrl,
          (edge.label || '').slice(0, 120),
          edge.selector || '',
          edge.edgeType || 'link'
        );
      }
    }

    this.db
      .prepare(
        `UPDATE sites SET page_count = (SELECT COUNT(*) FROM pages WHERE site_id = ?),
         last_crawled_at = ? WHERE site_id = ?`
      )
      .run(siteId, now, siteId);

    return pageId;
  }

  /**
   * Search indexed chunks using SQLite FTS5 BM25 ranking.
   */
  searchChunksFts(siteId, queryTokens, limit = 8) {
    const cleanTokens = queryTokens
      .map((t) => t.replace(/[^a-zA-Z0-9_]/g, ''))
      .filter((t) => t.length >= 2);
    if (cleanTokens.length === 0) return [];

    // Use OR query with prefix matching so partial/stemmed terms still retrieve relevant sections.
    const ftsExpr = cleanTokens.map((t) => `${t}*`).join(' OR ');
    try {
      const rows = this.db
        .prepare(
          `SELECT c.id, c.url, c.title, c.heading, c.landmark, c.content, c.selector_hint,
                  bm25(chunks_fts, 2.5, 2.0, 1.0) AS rank_score
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? AND c.site_id = ?
           ORDER BY rank_score ASC
           LIMIT ?`
        )
        .all(ftsExpr, siteId, limit);

      return rows.map((r) => ({
        id: r.id,
        url: r.url,
        title: r.title,
        heading: r.heading,
        landmark: r.landmark,
        content: r.content,
        selectorHint: r.selector_hint,
        ftsScore: Math.abs(Number(r.rank_score) || 0),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Fetch all chunks for a site (used for dense vector reranking or fallback inspection).
   */
  getSiteChunks(siteId, limit = 200) {
    return this.db
      .prepare(
        `SELECT id, url, title, heading, landmark, content, selector_hint, embedding_json
         FROM chunks WHERE site_id = ? LIMIT ?`
      )
      .all(siteId, limit);
  }

  listSites() {
    return this.db
      .prepare('SELECT site_id, origin, name, last_crawled_at, page_count FROM sites ORDER BY last_crawled_at DESC')
      .all();
  }

  getSitePages(siteId) {
    return this.db
      .prepare(
        `SELECT id, url, path, title, description, headings_json, landmarks_json,
                elements_json, media_json, documents_json, tables_json, metadata_json,
                source_type, updated_at
         FROM pages WHERE site_id = ? ORDER BY path ASC`
      )
      .all(siteId)
      .map((row) => ({
        ...row,
        headings: safeJsonParse(row.headings_json, []),
        landmarks: safeJsonParse(row.landmarks_json, []),
        elements: safeJsonParse(row.elements_json, []),
        media: safeJsonParse(row.media_json, { images: [], videos: [], audio: [] }),
        documents: safeJsonParse(row.documents_json, []),
        tables: safeJsonParse(row.tables_json, []),
        metadata: safeJsonParse(row.metadata_json, {}),
      }));
  }

  getSiteGraph(siteId) {
    const pages = this.getSitePages(siteId).map((p) => ({
      url: p.url,
      path: p.path,
      title: p.title,
      headingsCount: p.headings.length,
      elementsCount: p.elements.length,
      imagesCount: (p.media?.images || []).length,
      videosCount: (p.media?.videos || []).length,
      audioCount: (p.media?.audio || []).length,
      documentsCount: (p.documents || []).length,
      tablesCount: (p.tables || []).length,
      sourceType: p.source_type,
    }));
    const edges = this.db
      .prepare('SELECT source_url, target_url, label, selector, edge_type FROM nav_edges WHERE site_id = ?')
      .all(siteId);
    return { siteId, pages, edges };
  }

  getSession(sessionId, siteId) {
    const row = this.db
      .prepare('SELECT session_id, site_id, history_json, active_plan_json, updated_at FROM sessions WHERE session_id = ?')
      .get(sessionId);
    if (!row) {
      return { sessionId, siteId, history: [], activePlan: null };
    }
    return {
      sessionId: row.session_id,
      siteId: row.site_id,
      history: safeJsonParse(row.history_json, []),
      activePlan: safeJsonParse(row.active_plan_json, null),
      updatedAt: row.updated_at,
    };
  }

  saveSession({ sessionId, siteId, history = [], activePlan = null }) {
    const now = new Date().toISOString();
    const trimmedHistory = history.slice(-16);
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, site_id, history_json, active_plan_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           site_id = excluded.site_id,
           history_json = excluded.history_json,
           active_plan_json = excluded.active_plan_json,
           updated_at = excluded.updated_at`
      )
      .run(sessionId, siteId, JSON.stringify(trimmedHistory), JSON.stringify(activePlan), now);
  }

  deleteSite(siteId) {
    this.db.prepare('DELETE FROM sites WHERE site_id = ?').run(siteId);
  }

  close() {
    this.db.close();
  }
}

function safeJsonParse(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
