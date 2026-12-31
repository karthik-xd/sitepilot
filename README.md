# SitePilot — Universal AI Website Assistant

SitePilot is a general-purpose, zero-hardcoding AI assistant that can be embedded into any website to understand its structure, retrieve grounded site-specific facts, guide users step-by-step, and autonomously perform navigation or UI actions.

## Core Architecture

1. **Universal DOM Perception & Action SDK** ([widget/sitepilot.js](file:///x:/project_win/NLP/widget/sitepilot.js))
   - Runs inside an isolated Shadow DOM on any website via `<script src="/widget/sitepilot.js">`.
   - Extracts live page landmarks (`header`, `nav`, `main`, `aside`, `footer`, `form`), heading hierarchy, semantic sections, and visible interactive controls with unique CSS selectors.
   - Passively ingests live page & SPA route snapshots (`pushState`, `popstate`) via `/api/sites/ingest-dom`.
   - Draws an animated visual spotlight + floating tooltip on target elements and persists cross-page action plans across full page navigations.

2. **Universal Site Crawler & Knowledge Graph** ([src/crawler/html-parser.js](file:///x:/project_win/NLP/src/crawler/html-parser.js), [src/crawler/site-crawler.js](file:///x:/project_win/NLP/src/crawler/site-crawler.js), [src/storage/db.js](file:///x:/project_win/NLP/src/storage/db.js))
   - Respects `robots.txt` and `sitemap.xml`, crawls internal links, and stores structured pages, section chunks (indexed via SQLite FTS5 BM25), interactive controls, and site navigation edges.

3. **Hybrid Context-Aware Retriever & Unified Intent Planner** ([src/retrieval/retriever.js](file:///x:/project_win/NLP/src/retrieval/retriever.js), [src/agent/intent-planner.js](file:///x:/project_win/NLP/src/agent/intent-planner.js), [src/llm/provider.js](file:///x:/project_win/NLP/src/llm/provider.js))
   - Merges real-time current-page DOM context with site-wide FTS5 chunks and navigation graph paths.
   - Supports **Gemini** (`GEMINI_API_KEY`), **OpenAI** (`OPENAI_API_KEY`), **Ollama** (`OLLAMA_HOST`), and an out-of-the-box deterministic **local grounded planner** requiring zero API keys.
   - Enforces selector verification against the live DOM and confirmation gates for sensitive actions (checkout, bookings, submissions).

## Quick Start

```bash
npm start
```

Open `http://127.0.0.1:3456/console` to inspect indexed sites, crawl any URL, or launch the three diverse multi-page demos:
- **ShopSphere (E-Commerce):** `/demo/shop/index.html`
- **MediCare Clinic (Healthcare):** `/demo/clinic/index.html`
- **CloudDocs (Developer Docs):** `/demo/docs/index.html`

## Run Tests

```bash
npm test
```

## Optional LLM Configuration

```bash
# Gemini
set GEMINI_API_KEY=your_key
set LLM_PROVIDER=gemini

# OpenAI-compatible
set OPENAI_API_KEY=your_key
set LLM_PROVIDER=openai

# Local Ollama
set LLM_PROVIDER=ollama
set OLLAMA_HOST=http://127.0.0.1:11434
```

## License

MIT License — see [LICENSE](LICENSE).
