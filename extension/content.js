(function () {
  if (window.__SITEPILOT_LOADED__) return;
  window.__SITEPILOT_LOADED__ = true;

  const scriptEl = document.currentScript;
  const apiBase =
    (scriptEl && scriptEl.getAttribute('data-api-base')) ||
    (scriptEl ? new URL(scriptEl.src).origin : 'http://127.0.0.1:3456');
  const siteId =
    (scriptEl && scriptEl.getAttribute('data-site-id')) ||
    window.location.host.toLowerCase().replace(/[^a-z0-9.-]/g, '_');

  const isExtensionContext =
    typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.sendMessage);

  async function apiRequest(path, method = 'GET', body = null) {
    if (isExtensionContext) {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { type: 'SITEPILOT_API', path, method, body },
          (resp) => {
            if (chrome.runtime.lastError) {
              return reject(new Error(chrome.runtime.lastError.message));
            }
            if (!resp || !resp.ok) {
              return reject(new Error(resp?.data?.error || resp?.error || 'Extension bridge error'));
            }
            resolve(resp.data);
          }
        );
      });
    }
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  const SESSION_KEY = `sitepilot_session_${siteId}`;
  const PENDING_KEY = `sitepilot_pending_${siteId}`;
  const MESSAGES_KEY = `sitepilot_msgs_${siteId}`;
  const HUD_OPEN_KEY = `sitepilot_open_${siteId}`;

  let sessionId = sessionStorage.getItem(SESSION_KEY);
  if (!sessionId) {
    sessionId = 'sp_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    sessionStorage.setItem(SESSION_KEY, sessionId);
  }

  let modePreference = 'auto';
  let currentSteps = [];
  let activeStepIndex = -1;
  let activeHighlightEl = null;
  let stepListenerCleanup = null;

  // ---------------------------------------------------------------------------
  // 1. Universal Semantic DOM Perception
  // ---------------------------------------------------------------------------

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('#sitepilot-host-root')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cleanText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function computeUniqueSelector(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
      return '#' + CSS.escape(el.id);
    }
    const testId = el.getAttribute('data-testid');
    if (testId) {
      const sel = `${el.tagName.toLowerCase()}[data-testid="${CSS.escape(testId)}"]`;
      if (document.querySelectorAll(sel).length === 1) return sel;
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr) {
      const sel = `${el.tagName.toLowerCase()}[name="${CSS.escape(nameAttr)}"]`;
      if (document.querySelectorAll(sel).length === 1) return sel;
    }
    if (el.tagName === 'A' && el.getAttribute('href')) {
      const href = el.getAttribute('href');
      const sel = `a[href="${CSS.escape(href)}"]`;
      if (document.querySelectorAll(sel).length === 1) return sel;
    }

    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + CSS.escape(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function resolveElementLabel(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return cleanText(aria);

    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) return cleanText(lbl.innerText);
    }
    const parentLabel = el.closest('label');
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll('input,select,textarea').forEach((n) => n.remove());
      const txt = cleanText(clone.textContent);
      if (txt) return txt;
    }

    return cleanText(
      el.innerText ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.getAttribute('value') ||
        el.getAttribute('name') ||
        el.getAttribute('href') ||
        el.tagName.toLowerCase()
    ).slice(0, 100);
  }

  function findLandmark(el) {
    const lm = el.closest('header,nav,main,aside,footer,form,[role="navigation"],[role="main"],[role="search"]');
    if (!lm) return 'main';
    return lm.getAttribute('role') || lm.tagName.toLowerCase();
  }

  function getAccessibleDocs() {
    const docs = [document];
    document.querySelectorAll('iframe, frame').forEach((f) => {
      try {
        if (f.contentDocument && f.contentDocument.body) {
          docs.push(f.contentDocument);
        }
      } catch {
        // Cross-origin frame: safely skip
      }
    });
    return docs;
  }

  function extractPageSnapshot() {
    const docs = getAccessibleDocs();
    const landmarks = [];
    const headings = [];
    const elements = [];
    const sections = [];
    const seenTexts = new Set();

    docs.forEach((doc, docIdx) => {
      const isRootDoc = docIdx === 0;
      Array.from(
        doc.querySelectorAll('header,nav,main,aside,footer,form,[role="navigation"],[role="main"],[role="search"]')
      )
        .filter(isVisible)
        .forEach((el) => landmarks.push(el.getAttribute('role') || el.tagName.toLowerCase()));

      Array.from(doc.querySelectorAll('h1,h2,h3,h4'))
        .filter(isVisible)
        .slice(0, 30)
        .forEach((h) => {
          const text = cleanText(h.innerText).slice(0, 140);
          if (text) {
            headings.push({
              level: Number(h.tagName.slice(1)),
              text,
              selector: isRootDoc ? computeUniqueSelector(h) : null,
            });
          }
        });

      Array.from(
        doc.querySelectorAll(
          'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="tab"],[role="menuitem"]'
        )
      )
        .filter(isVisible)
        .slice(0, 90)
        .forEach((el) => {
          if (elements.length >= 140) return;
          const tag = el.tagName.toLowerCase();
          const kind =
            tag === 'a'
              ? 'link'
              : tag === 'select'
                ? 'select'
                : tag === 'input' || tag === 'textarea'
                  ? 'input'
                  : 'button';
          const item = {
            kind,
            tag,
            type: el.getAttribute('type') || kind,
            name: el.getAttribute('name') || '',
            label: resolveElementLabel(el),
            placeholder: el.getAttribute('placeholder') || '',
            href: tag === 'a' ? el.href : '',
            selector: isRootDoc ? computeUniqueSelector(el) : null,
            landmark: findLandmark(el),
          };
          if (tag === 'select') {
            item.options = Array.from(el.options).slice(0, 20).map((o) => cleanText(o.text));
          }
          elements.push(item);
        });

      doc.querySelectorAll('main section, main article, section, article, main, [role="main"]').forEach((sec) => {
        if (!isVisible(sec) || sections.length >= 25) return;
        const headingEl = sec.querySelector('h1,h2,h3,h4');
        const headingText = headingEl ? cleanText(headingEl.innerText) : doc.title || document.title;
        const text = cleanText(sec.innerText).slice(0, 1200);
        if (text.length < 25 || seenTexts.has(text.slice(0, 80))) return;
        seenTexts.add(text.slice(0, 80));
        sections.push({
          heading: headingText,
          landmark: findLandmark(sec),
          content: text,
          selector: isRootDoc ? computeUniqueSelector(headingEl || sec) : null,
        });
      });

      if (doc.body && sections.length < 25) {
        const bodyText = cleanText(doc.body.innerText).slice(0, 1800);
        if (bodyText && !seenTexts.has(bodyText.slice(0, 80))) {
          seenTexts.add(bodyText.slice(0, 80));
          sections.push({
            heading: doc.title || document.title || 'Page Content',
            landmark: 'main',
            content: bodyText,
            selector: isRootDoc ? 'body' : null,
          });
        }
      }
    });

    const navEdges = elements
      .filter((e) => e.kind === 'link' && e.href && e.href.startsWith(window.location.origin))
      .map((e) => ({
        targetUrl: e.href.split('#')[0],
        label: e.label,
        selector: e.selector,
        edgeType: ['nav', 'header', 'footer', 'aside'].includes(e.landmark) ? 'nav_link' : 'link',
      }));

    // Multi-modal extraction from live DOM (images, videos, audio, documents, tables)
    const images = Array.from(document.querySelectorAll('img'))
      .filter(isVisible)
      .slice(0, 60)
      .map((img) => ({
        src: img.currentSrc || img.src || '',
        alt: cleanText(img.alt || img.title || ''),
        width: img.naturalWidth || img.width || '',
        height: img.naturalHeight || img.height || '',
        landmark: findLandmark(img),
      }))
      .filter((i) => i.src && !i.src.startsWith('data:'));

    const videos = [];
    document.querySelectorAll('video, iframe').forEach((v) => {
      if (!isVisible(v)) return;
      const src = v.tagName === 'VIDEO' ? (v.currentSrc || v.src || v.querySelector('source')?.src || '') : (v.src || '');
      if (!src) return;
      if (v.tagName === 'IFRAME' && !/(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|loom\.com|wistia\.|player\.)/i.test(src)) return;
      videos.push({
        src,
        poster: v.getAttribute('poster') || '',
        title: cleanText(v.getAttribute('title') || v.getAttribute('aria-label') || 'Video'),
        kind: v.tagName === 'VIDEO' ? 'html5_video' : 'iframe_embed',
      });
    });

    const audio = Array.from(document.querySelectorAll('audio'))
      .map((a) => ({
        src: a.currentSrc || a.src || a.querySelector('source')?.src || '',
        title: cleanText(a.getAttribute('title') || a.getAttribute('aria-label') || 'Audio'),
      }))
      .filter((a) => a.src);

    const docRe = /\.(pdf|docx?|xlsx?|csv|pptx?|zip|txt|json|xml)(?:[?#]|$)/i;
    const documents = elements
      .filter((e) => e.kind === 'link' && e.href && docRe.test(e.href))
      .map((e) => ({
        url: e.href,
        label: e.label,
        ext: (e.href.match(docRe)?.[1] || 'file').toLowerCase(),
      }));

    const tables = Array.from(document.querySelectorAll('table'))
      .filter(isVisible)
      .slice(0, 15)
      .map((t) => ({
        caption: cleanText(t.querySelector('caption')?.innerText || ''),
        headers: Array.from(t.querySelectorAll('thead th, tr:first-child th')).map((th) => cleanText(th.innerText)).filter(Boolean),
        rowCount: t.querySelectorAll('tr').length,
      }));

    return {
      url: window.location.href.split('#')[0],
      path: window.location.pathname + window.location.search,
      origin: window.location.origin,
      title: document.title || window.location.pathname,
      description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
      landmarks: Array.from(new Set(landmarks)),
      headings,
      elements,
      media: { images, videos: videos.slice(0, 20), audio: audio.slice(0, 15) },
      documents: documents.slice(0, 40),
      tables,
      sections: sections.slice(0, 25),
      navEdges,
    };
  }

  // Passive background DOM ingestion so SPAs & dynamic pages stay indexed
  let lastIngestedSignature = '';
  async function syncLiveDomToBackend() {
    try {
      const snap = extractPageSnapshot();
      const sig = `${snap.url}|${snap.headings.length}|${snap.elements.length}|${snap.sections.map((s) => s.content.slice(0, 40)).join('')}`;
      if (sig === lastIngestedSignature) return;
      lastIngestedSignature = sig;

      const resp = await apiRequest('/api/sites/ingest-dom', 'POST', {
        siteId,
        snapshot: snap,
        autoBackgroundCrawl: true,
      });
      if (resp?.backgroundJob?.id) {
        $opsStatus.textContent = `[AUTO_BG] ${resp.backgroundJob.id} scraping site...`;
        pollJobUntilDone(resp.backgroundJob.id);
      }
    } catch {
      // Non-fatal if backend is temporarily unreachable
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Shadow DOM UI & Visual Spotlight Overlay
  // ---------------------------------------------------------------------------

  const hostRoot = document.createElement('div');
  hostRoot.id = 'sitepilot-host-root';
  document.documentElement.appendChild(hostRoot);
  const shadow = hostRoot.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      * { box-sizing: border-box; }
      .sp-spotlight {
        position: fixed; pointer-events: none; z-index: 2147483640;
        border: 2.5px solid #F97316; border-radius: 10px;
        box-shadow: 0 0 0 9999px rgba(23, 23, 23, 0.18), 0 0 20px rgba(249, 115, 22, 0.85);
        transition: all 0.25s ease; display: none;
      }
      .sp-tooltip {
        position: fixed; z-index: 2147483642; max-width: 270px;
        background: rgba(23, 23, 23, 0.58);
        color: #FFF7ED; padding: 9px 11px; border-radius: 10px;
        font-size: 12px; line-height: 1.4; box-shadow: 0 10px 24px rgba(0, 0, 0, 0.38);
        border: 1px solid rgba(249, 115, 22, 0.78); display: none;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
      }
      .sp-tooltip-badge {
        display: inline-block; background: rgba(234, 88, 12, 0.88); color: #FFF7ED; font-size: 10px;
        font-weight: 700; padding: 2px 7px; border-radius: 99px; margin-bottom: 4px;
      }
      .sp-tooltip-actions { margin-top: 6px; display: flex; gap: 6px; }
      .sp-tooltip-btn {
        background: rgba(255, 247, 237, 0.9); color: #171717; border: none; border-radius: 99px;
        padding: 4px 10px; font-size: 11px; font-weight: 700; cursor: pointer; text-shadow: none;
      }
      .sp-tooltip-btn.secondary { background: rgba(41, 37, 36, 0.65); color: #FDBA74; border: 1px solid rgba(253,186,116,0.35); }

      .sp-launcher {
        position: fixed; bottom: 16px; right: 18px; z-index: 2147483645;
        background: linear-gradient(135deg, rgba(234, 88, 12, 0.72), rgba(249, 115, 22, 0.72));
        color: #FFF7ED; border: 1px solid rgba(253, 186, 116, 0.65); border-radius: 999px; padding: 8px 13px;
        font-size: 12px; font-weight: 700; cursor: pointer;
        box-shadow: 0 8px 20px rgba(234, 88, 12, 0.3);
        display: flex; align-items: center; gap: 6px; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.65);
      }
      .sp-launcher:hover { transform: translateY(-1px); }

      .sp-panel {
        --sp-bg: rgba(23, 23, 23, 0.36);
        --sp-surface: rgba(41, 37, 36, 0.32);
        --sp-msg: rgba(23, 23, 23, 0.44);
        position: fixed; bottom: 60px; right: 18px; z-index: 2147483646;
        width: 312px; max-width: calc(100vw - 24px); height: 396px; max-height: calc(100vh - 80px);
        background: var(--sp-bg); color: #FFF7ED; border-radius: 13px;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.38), 0 0 0 1px rgba(249, 115, 22, 0.35);
        border: 1px solid rgba(253, 186, 116, 0.32); display: none; flex-direction: column; overflow: hidden;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.92);
      }
      .sp-panel.ghost {
        --sp-bg: rgba(23, 23, 23, 0.18);
        --sp-surface: rgba(41, 37, 36, 0.18);
        --sp-msg: rgba(23, 23, 23, 0.32);
      }
      .sp-panel.solid {
        --sp-bg: rgba(23, 23, 23, 0.74);
        --sp-surface: rgba(41, 37, 36, 0.70);
        --sp-msg: rgba(41, 37, 36, 0.78);
      }
      .sp-panel.open { display: flex; }

      .sp-header {
        background: var(--sp-surface); color: #FFF7ED;
        padding: 8px 11px; display: flex; justify-content: space-between; align-items: center;
        border-bottom: 1px solid rgba(253, 186, 116, 0.22);
      }
      .sp-header-title {
        font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 11.5px; font-weight: 800; margin: 0; color: #F97316;
        display: flex; align-items: center; gap: 6px; letter-spacing: 0.04em;
      }
      .sp-live-dot {
        width: 6px; height: 6px; border-radius: 50%; background: #22C55E;
        box-shadow: 0 0 8px #22C55E; display: inline-block;
      }
      .sp-header-sub {
        font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 9.5px; color: #FDBA74; margin-top: 2px; max-width: 210px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .sp-hdr-actions { display: flex; gap: 5px; align-items: center; }
      .sp-icon-btn {
        background: rgba(23, 23, 23, 0.42); border: 1px solid rgba(253,186,116,0.3); color: #FFF7ED;
        height: 22px; min-width: 22px; padding: 0 6px; border-radius: 7px; cursor: pointer; font-size: 11px; font-weight: 700;
      }

      .sp-func-tabs {
        display: flex; gap: 4px; padding: 4px 8px; background: var(--sp-surface);
        border-bottom: 1px solid rgba(253,186,116,0.16);
      }
      .sp-func-tab {
        flex: 1; padding: 4px 4px; font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 10px; font-weight: 700; border-radius: 7px;
        border: 1px solid transparent; background: transparent; color: rgba(255,247,237,0.78); cursor: pointer;
      }
      .sp-func-tab.active {
        background: rgba(234, 88, 12, 0.68); color: #FFF7ED; border-color: rgba(253, 186, 116, 0.48);
      }

      .sp-view { display: none; flex: 1; flex-direction: column; min-height: 0; }
      .sp-view.active { display: flex; }

      .sp-modes {
        display: flex; gap: 5px; padding: 5px 8px; background: rgba(23, 23, 23, 0.16); border-bottom: 1px solid rgba(253,186,116,0.14);
      }
      .sp-mode-btn {
        flex: 1; padding: 3px 6px; font-size: 10px; font-weight: 700; border-radius: 99px;
        border: 1px solid rgba(253,186,116,0.24); background: rgba(23,23,23,0.34); color: #FDBA74; cursor: pointer;
      }
      .sp-mode-btn.active { background: rgba(234, 88, 12, 0.78); color: #FFF7ED; border-color: #F97316; }

      .sp-messages, .sp-scroll-pane {
        flex: 1; overflow-y: auto; padding: 9px; display: flex; flex-direction: column; gap: 7px;
        background: transparent;
      }
      .sp-msg {
        max-width: 92%; padding: 7px 10px; border-radius: 10px; font-size: 11.5px; line-height: 1.4;
        white-space: pre-wrap; word-break: break-word;
      }
      .sp-msg.user { align-self: flex-end; background: rgba(234, 88, 12, 0.72); color: #FFF7ED; border-bottom-right-radius: 3px; }
      .sp-msg.assistant { align-self: flex-start; background: var(--sp-msg); color: #FFF7ED; border: 1px solid rgba(253,186,116,0.26); border-bottom-left-radius: 3px; }

      .sp-citations { margin-top: 6px; border-top: 1px solid rgba(253,186,116,0.18); padding-top: 5px; display: flex; flex-direction: column; gap: 3px; }
      .sp-cite-link { font-size: 10px; color: #FDBA74; text-decoration: none; display: block; font-weight: 600; }
      .sp-cite-link:hover { text-decoration: underline; }

      .sp-steps { margin-top: 6px; display: flex; flex-direction: column; gap: 5px; }
      .sp-step {
        background: rgba(23, 23, 23, 0.42); border: 1px solid rgba(253,186,116,0.24); border-radius: 7px; padding: 5px 7px;
        font-size: 11px; display: flex; flex-direction: column; gap: 3px;
      }
      .sp-step.active { border-color: #F97316; box-shadow: 0 2px 8px rgba(249,115,22,0.22); }
      .sp-step-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .sp-step-btn {
        background: rgba(234, 88, 12, 0.84); color: #FFF7ED; border: none; border-radius: 99px; padding: 3px 9px;
        font-size: 10px; font-weight: 600; cursor: pointer; flex-shrink: 0; white-space: nowrap;
      }
      .sp-step-btn.warn { background: #FFF7ED; color: #171717; text-shadow: none; }

      .sp-chips {
        padding: 4px 8px; display: flex; gap: 5px; overflow-x: auto; background: var(--sp-surface); border-top: 1px solid rgba(253,186,116,0.14);
      }
      .sp-chip {
        flex-shrink: 0; font-size: 10px; font-weight: 600; padding: 3px 8px; border-radius: 99px;
        background: rgba(23,23,23,0.42); color: #FDBA74; border: 1px solid rgba(253,186,116,0.28); cursor: pointer;
      }

      .sp-input-row {
        display: flex; gap: 6px; padding: 7px 9px; background: var(--sp-surface); border-top: 1px solid rgba(253,186,116,0.2);
      }
      .sp-input {
        flex: 1; background: rgba(23,23,23,0.42); border: 1px solid rgba(253,186,116,0.3); border-radius: 99px; padding: 6px 11px;
        font-size: 11.5px; color: #FFF7ED; outline: none;
      }
      .sp-input::placeholder { color: rgba(255, 247, 237, 0.68); }
      .sp-input:focus { border-color: #F97316; }
      .sp-send {
        background: linear-gradient(135deg, rgba(234,88,12,0.85), rgba(249,115,22,0.85)); color: #FFF7ED; border: none; border-radius: 99px;
        padding: 0 12px; font-size: 11px; font-weight: 700; cursor: pointer;
      }

      .sp-card-glass {
        background: var(--sp-msg); border: 1px solid rgba(253,186,116,0.24); border-radius: 9px;
        padding: 8px 10px; font-size: 11px;
      }
      .sp-card-glass h4 {
        margin: 0 0 5px; font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 10px; color: #FDBA74; text-transform: uppercase;
      }
      .sp-asset-item {
        display: flex; justify-content: space-between; align-items: center; gap: 6px;
        padding: 4px 0; border-bottom: 1px solid rgba(253,186,116,0.12); font-size: 11px;
      }
      .sp-asset-item:last-child { border-bottom: none; }
      .sp-asset-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 195px; }
      .sp-ops-btn {
        width: 100%; padding: 6px 10px; border-radius: 8px; border: 1px solid rgba(253,186,116,0.32);
        background: rgba(234, 88, 12, 0.72); color: #FFF7ED; font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 10.5px; font-weight: 700; cursor: pointer; text-align: left;
      }
      .sp-ops-btn.sec { background: rgba(23, 23, 23, 0.42); color: #FDBA74; }
    </style>

    <div class="sp-spotlight" id="spSpotlight"></div>
    <div class="sp-tooltip" id="spTooltip">
      <div class="sp-tooltip-badge" id="spTooltipBadge">Step</div>
      <div id="spTooltipText"></div>
      <div class="sp-tooltip-actions" id="spTooltipActions"></div>
    </div>

    <button class="sp-launcher" id="spLauncher" aria-label="Open SitePilot Assistant">
      <span>&gt;_</span><span>SitePilot AI</span>
    </button>

    <div class="sp-panel" id="spPanel" role="dialog" aria-label="SitePilot Website Assistant">
      <div class="sp-header">
        <div>
          <div class="sp-header-title"><span class="sp-live-dot"></span>&gt;_ SITEPILOT // HUD</div>
          <div class="sp-header-sub" id="spPageLabel">[SCANNING_DOM...]</div>
        </div>
        <div class="sp-hdr-actions">
          <button class="sp-icon-btn" id="spOpacityBtn" title="Cycle HUD Transparency">◐</button>
          <button class="sp-icon-btn" id="spClose" title="Close">×</button>
        </div>
      </div>

      <div class="sp-func-tabs">
        <button class="sp-func-tab active" data-tab="chat">&gt;_ CHAT</button>
        <button class="sp-func-tab" data-tab="assets">ASSETS</button>
        <button class="sp-func-tab" data-tab="ops">SITE OPS</button>
      </div>

      <div class="sp-view active" id="spViewChat">
        <div class="sp-modes">
          <button class="sp-mode-btn active" data-mode="auto">Auto</button>
          <button class="sp-mode-btn" data-mode="guide">Guide Me</button>
          <button class="sp-mode-btn" data-mode="act">Act For Me</button>
        </div>
        <div class="sp-messages" id="spMessages"></div>
        <div class="sp-chips" id="spChips"></div>
        <form class="sp-input-row" id="spForm">
          <input class="sp-input" id="spInput" placeholder=">_ ask or command this page..." autocomplete="off" />
          <button class="sp-send" type="submit">EXEC</button>
        </form>
      </div>

      <div class="sp-view" id="spViewAssets">
        <div class="sp-scroll-pane" id="spAssetsPane">Scanning page assets...</div>
      </div>

      <div class="sp-view" id="spViewOps">
        <div class="sp-scroll-pane">
          <div class="sp-card-glass">
            <h4>Domain Indexing &amp; Background Queue</h4>
            <div style="display:grid;gap:6px;">
              <button class="sp-ops-btn" id="spBgCrawlBtn" type="button">&gt; BG SCRAPE &amp; EXTRACT INFO</button>
              <button class="sp-ops-btn sec" id="spCrawlDomainBtn" type="button">&gt; SYNC CRAWL THIS SITE</button>
              <button class="sp-ops-btn sec" id="spServerInfoBtn" type="button">&gt; SERVER LOCATION &amp; HOST INFO</button>
              <button class="sp-ops-btn sec" id="spBgJobsBtn" type="button">&gt; REFRESH BACKGROUND QUEUE</button>
              <button class="sp-ops-btn sec" id="spRescanDomBtn" type="button">&gt; RESCAN LIVE DOM SNAPSHOT</button>
              <button class="sp-ops-btn sec" id="spOpenConsoleBtn" type="button">&gt; OPEN 3D KNOWLEDGE GRAPH</button>
              <button class="sp-ops-btn sec" id="spClearChatBtn" type="button">&gt; CLEAR SESSION LOG</button>
            </div>
            <div id="spOpsStatus" style="margin-top:8px;font-size:10.5px;color:#FDBA74;font-family:monospace;white-space:pre-wrap;">[READY]</div>
            <div id="spBgJobsPane" style="margin-top:8px;display:grid;gap:5px;"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const $spotlight = shadow.getElementById('spSpotlight');
  const $tooltip = shadow.getElementById('spTooltip');
  const $tooltipBadge = shadow.getElementById('spTooltipBadge');
  const $tooltipText = shadow.getElementById('spTooltipText');
  const $tooltipActions = shadow.getElementById('spTooltipActions');
  const $launcher = shadow.getElementById('spLauncher');
  const $panel = shadow.getElementById('spPanel');
  const $close = shadow.getElementById('spClose');
  const $opacityBtn = shadow.getElementById('spOpacityBtn');
  const $pageLabel = shadow.getElementById('spPageLabel');
  const $messages = shadow.getElementById('spMessages');
  const $chips = shadow.getElementById('spChips');
  const $form = shadow.getElementById('spForm');
  const $input = shadow.getElementById('spInput');
  const $assetsPane = shadow.getElementById('spAssetsPane');
  const $opsStatus = shadow.getElementById('spOpsStatus');

  function clearSpotlight() {
    $spotlight.style.display = 'none';
    $tooltip.style.display = 'none';
    activeHighlightEl = null;
    if (stepListenerCleanup) {
      stepListenerCleanup();
      stepListenerCleanup = null;
    }
  }

  function positionSpotlight() {
    if (!activeHighlightEl || !document.contains(activeHighlightEl)) return;
    const rect = activeHighlightEl.getBoundingClientRect();
    const pad = 6;
    $spotlight.style.left = Math.max(4, rect.left - pad) + 'px';
    $spotlight.style.top = Math.max(4, rect.top - pad) + 'px';
    $spotlight.style.width = rect.width + pad * 2 + 'px';
    $spotlight.style.height = rect.height + pad * 2 + 'px';
    $spotlight.style.display = 'block';

    const tipTop = rect.bottom + 14 + 140 < window.innerHeight ? rect.bottom + 14 : Math.max(12, rect.top - 130);
    const tipLeft = Math.min(window.innerWidth - 336, Math.max(12, rect.left));
    $tooltip.style.top = tipTop + 'px';
    $tooltip.style.left = tipLeft + 'px';
    $tooltip.style.display = 'block';
  }

  window.addEventListener('scroll', positionSpotlight, true);
  window.addEventListener('resize', positionSpotlight);

  function highlightSelector(selector, message, badgeText = 'Highlighted', onConfirm = null) {
    clearSpotlight();
    if (!selector) return false;
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {
      return false;
    }
    if (!el) return false;

    activeHighlightEl = el;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $tooltipBadge.textContent = badgeText;
    $tooltipText.textContent = message;
    $tooltipActions.innerHTML = '';

    if (onConfirm) {
      const confirmBtn = document.createElement('button');
      confirmBtn.className = 'sp-tooltip-btn';
      confirmBtn.textContent = 'Confirm & Run';
      confirmBtn.onclick = () => {
        clearSpotlight();
        onConfirm();
      };
      $tooltipActions.appendChild(confirmBtn);
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.className = 'sp-tooltip-btn secondary';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.onclick = clearSpotlight;
    $tooltipActions.appendChild(dismissBtn);

    setTimeout(positionSpotlight, 180);
    return true;
  }

  // ---------------------------------------------------------------------------
  // 3. Autonomous Action Executor & Step Guidance
  // ---------------------------------------------------------------------------

  async function executeStep(step, index) {
    activeStepIndex = index;
    const isLast = index >= currentSteps.length - 1;

    if (step.requiresConfirmation && !step._confirmed) {
      highlightSelector(
        step.targetSelector,
        `Confirmation required: ${step.instruction}`,
        `Step ${index + 1} · Confirm`,
        () => {
          step._confirmed = true;
          executeStep(step, index);
        }
      );
      return;
    }

    if (step.actionType === 'navigate' && step.targetUrl) {
      sessionStorage.setItem(HUD_OPEN_KEY, '1');
      if (!isLast) {
        sessionStorage.setItem(PENDING_KEY, JSON.stringify({ active: true }));
      }
      window.location.href = step.targetUrl;
      return;
    }

    if (step.actionType === 'open_tab' && step.targetUrl) {
      const isBg = step.value === 'background';
      if (isExtensionContext) {
        chrome.runtime.sendMessage(
          { type: 'SITEPILOT_OPEN_TAB', url: step.targetUrl, active: !isBg, autoInject: true },
          (resp) => {
            if (!resp?.ok && !isBg) window.open(step.targetUrl, '_blank', 'noopener');
          }
        );
      } else {
        window.open(step.targetUrl, '_blank', 'noopener');
      }
      return;
    }

    if (step.actionType === 'bg_crawl') {
      try {
        const res = await apiRequest('/api/jobs/crawl', 'POST', {
          url: step.targetUrl || window.location.href,
          siteId,
          maxPages: 15,
          maxDepth: 2,
        });
        const job = res.job;
        renderMessage({
          role: 'assistant',
          text: `[BG SCRAPE STARTED] ${job.id} on ${job.targetUrl}. Extracting pages, images, videos, docs, tables, and contacts in background...`,
        }, true);
        pollJobUntilDone(job.id);
      } catch (err) {
        renderMessage({ role: 'assistant', text: `[BG SCRAPE ERR] ${err.message}` }, true);
      }
      return;
    }

    if (step.actionType === 'bg_command') {
      try {
        const res = await apiRequest('/api/jobs/command', 'POST', {
          siteId,
          query: step.value || step.instruction,
          url: step.targetUrl || window.location.href,
          maxPages: 12,
        });
        const job = res.job;
        renderMessage({
          role: 'assistant',
          text: `[BG COMMAND QUEUED] ${job.id}: "${job.query}". Running in background...`,
        }, true);
        pollJobUntilDone(job.id);
      } catch (err) {
        renderMessage({ role: 'assistant', text: `[BG COMMAND ERR] ${err.message}` }, true);
      }
      return;
    }

    if (step.actionType === 'bg_jobs') {
      try {
        const res = await apiRequest('/api/jobs', 'GET');
        const jobs = (res.jobs || []).slice(0, 5);
        renderMessage({
          role: 'assistant',
          text: jobs.length
            ? jobs
                .map(
                  (j) =>
                    `[${j.status.toUpperCase()}] ${j.type} (${j.siteId}) · pages=${j.progress.pagesDone} · img=${j.extracted.images} doc=${j.extracted.documents} email=${j.extracted.emails}`
                )
                .join('\n')
            : 'No background scraping or command jobs yet.',
        }, true);
      } catch (err) {
        renderMessage({ role: 'assistant', text: `[BG JOBS ERR] ${err.message}` }, true);
      }
      return;
    }

    if (step.actionType === 'scroll_dir') {
      const dir = step.value || 'down';
      if (dir === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
      else if (dir === 'bottom') window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      else if (dir === 'up') window.scrollBy({ top: -Math.round(window.innerHeight * 0.75), behavior: 'smooth' });
      else window.scrollBy({ top: Math.round(window.innerHeight * 0.75), behavior: 'smooth' });
      return;
    }

    if (step.actionType === 'history') {
      if (step.value === 'forward') window.history.forward();
      else if (step.value === 'reload') window.location.reload();
      else window.history.back();
      return;
    }

    if (step.actionType === 'list_tabs') {
      if (!isExtensionContext) {
        renderMessage({ role: 'assistant', text: 'Tab listing requires the SitePilot browser extension. Use "open tab <url>" to open a new tab.' }, true);
        return;
      }
      chrome.runtime.sendMessage({ type: 'SITEPILOT_LIST_TABS' }, (resp) => {
        const tabs = resp?.tabs || [];
        renderMessage({
          role: 'assistant',
          text: `Open tabs (${tabs.length}):`,
          steps: tabs.slice(0, 8).map((t, i) => ({
            id: `tab-${i}`,
            instruction: `${t.active ? '[ACTIVE] ' : ''}${(t.title || t.url || '').slice(0, 42)}`,
            actionType: 'switch_tab',
            value: String(t.id),
          })),
        }, true);
      });
      return;
    }

    if (step.actionType === 'switch_tab' && step.value) {
      if (!isExtensionContext) return;
      const numericId = Number(step.value);
      if (!Number.isNaN(numericId)) {
        chrome.runtime.sendMessage({ type: 'SITEPILOT_SWITCH_TAB', tabId: numericId });
      } else {
        chrome.runtime.sendMessage({ type: 'SITEPILOT_LIST_TABS' }, (resp) => {
          const match = (resp?.tabs || []).find((t) =>
            `${t.title} ${t.url}`.toLowerCase().includes(step.value.toLowerCase())
          );
          if (match) chrome.runtime.sendMessage({ type: 'SITEPILOT_SWITCH_TAB', tabId: match.id });
          else renderMessage({ role: 'assistant', text: `No open tab matched "${step.value}".` }, true);
        });
      }
      return;
    }

    if (step.actionType === 'close_tab') {
      if (isExtensionContext) {
        chrome.runtime.sendMessage({ type: 'SITEPILOT_CLOSE_TAB' });
      } else {
        window.close();
      }
      return;
    }

    if (step.actionType === 'inspect_server') {
      try {
        const target = step.targetUrl || window.location.href;
        const [srv, tgt] = await Promise.all([
          apiRequest('/api/server-info', 'GET'),
          apiRequest(`/api/inspect-target?url=${encodeURIComponent(target)}`, 'GET'),
        ]);
        const loc = tgt.location?.city
          ? `${tgt.location.city}${tgt.location.region ? ', ' + tgt.location.region : ''}, ${tgt.location.country || ''}`
          : tgt.location?.label || 'Unknown';
        const isp = tgt.location?.isp ? ` (${tgt.location.isp})` : '';
        const hdrs = Object.entries(tgt.headers || {}).map(([k, v]) => `${k}: ${v}`).join(' | ');
        renderMessage({
          role: 'assistant',
          text: [
            `[TARGET HOST] ${tgt.hostname}:${tgt.port} (${tgt.ip}, ${tgt.ipFamily})`,
            `[LOCATION] ${loc}${isp}`,
            `[HTTP] status=${tgt.httpStatus ?? 'n/a'} | robots.txt=${tgt.robotsFound} | sitemap.xml=${tgt.sitemapFound}`,
            hdrs ? `[HEADERS] ${hdrs}` : '',
            `[SITEPILOT SERVER] ${srv.baseUrl} on ${srv.hostname} (${srv.platform}) · engine=${srv.provider}`,
          ].filter(Boolean).join('\n'),
        }, true);
      } catch (err) {
        renderMessage({ role: 'assistant', text: `Server lookup error: ${err.message}` }, true);
      }
      return;
    }

    let target = null;
    if (step.targetSelector) {
      try {
        target = document.querySelector(step.targetSelector);
      } catch {
        target = null;
      }
    }

    if (!target) {
      if (step.targetUrl) {
        window.location.href = step.targetUrl;
      }
      return;
    }

    if (step.actionType === 'highlight' || step.actionType === 'scroll') {
      highlightSelector(step.targetSelector, step.instruction, `Step ${index + 1} of ${currentSteps.length}`);
      if (!isLast) {
        const handler = () => {
          setTimeout(() => executeStep(currentSteps[index + 1], index + 1), 350);
        };
        target.addEventListener('click', handler, { once: true });
        stepListenerCleanup = () => target.removeEventListener('click', handler);
      }
      return;
    }

    if (step.actionType === 'type' && step.value !== null && step.value !== undefined) {
      highlightSelector(step.targetSelector, step.instruction, `Typing...`);
      target.focus();
      target.value = step.value;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      if (!isLast) {
        setTimeout(() => executeStep(currentSteps[index + 1], index + 1), 450);
      }
      return;
    }

    if (step.actionType === 'select' && step.value) {
      highlightSelector(step.targetSelector, step.instruction, `Selecting...`);
      const opt = Array.from(target.options || []).find((o) =>
        o.text.toLowerCase().includes(step.value.toLowerCase())
      );
      if (opt) {
        target.value = opt.value;
        target.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (!isLast) {
        setTimeout(() => executeStep(currentSteps[index + 1], index + 1), 400);
      }
      return;
    }

    if (step.actionType === 'click') {
      const willNavigate =
        step.expectsNavigation || (target.tagName === 'A' && target.getAttribute('href') && !target.getAttribute('href').startsWith('#'));
      if (willNavigate) {
        sessionStorage.setItem(HUD_OPEN_KEY, '1');
        if (!isLast) {
          sessionStorage.setItem(PENDING_KEY, JSON.stringify({ active: true }));
        }
      }
      highlightSelector(step.targetSelector, step.instruction, `Clicking...`);
      setTimeout(() => {
        target.click();
        if (!willNavigate && !isLast) {
          setTimeout(() => executeStep(currentSteps[index + 1], index + 1), 450);
        }
      }, 350);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Messaging, History & Dynamic Suggestions
  // ---------------------------------------------------------------------------

  function loadStoredMessages() {
    try {
      return JSON.parse(sessionStorage.getItem(MESSAGES_KEY) || '[]');
    } catch {
      return [];
    }
  }

  function saveStoredMessages(msgs) {
    try {
      sessionStorage.setItem(MESSAGES_KEY, JSON.stringify(msgs.slice(-20)));
    } catch {}
  }

  function renderMessage(msg, persist = true) {
    if (persist) {
      const existing = loadStoredMessages();
      existing.push(msg);
      saveStoredMessages(existing);
    }

    const bubble = document.createElement('div');
    bubble.className = `sp-msg ${msg.role}`;
    bubble.textContent = msg.text;

    if (msg.highlightTarget?.selector) {
      const showBtn = document.createElement('button');
      showBtn.className = 'sp-step-btn';
      showBtn.style.marginTop = '8px';
      showBtn.style.display = 'inline-block';
      showBtn.textContent = `Show "${msg.highlightTarget.label}"`;
      showBtn.onclick = () =>
        highlightSelector(
          msg.highlightTarget.selector,
          msg.highlightTarget.message || msg.highlightTarget.label,
          'Located'
        );
      bubble.appendChild(document.createElement('br'));
      bubble.appendChild(showBtn);
    }

    if (msg.steps?.length) {
      const stepsBox = document.createElement('div');
      stepsBox.className = 'sp-steps';
      msg.steps.forEach((step, idx) => {
        const card = document.createElement('div');
        card.className = `sp-step ${idx === activeStepIndex ? 'active' : ''}`;
        const row = document.createElement('div');
        row.className = 'sp-step-row';

        const txt = document.createElement('span');
        txt.textContent = `${idx + 1}. ${step.instruction}`;
        row.appendChild(txt);

        const btn = document.createElement('button');
        btn.className = `sp-step-btn ${step.requiresConfirmation ? 'warn' : ''}`;
        btn.textContent = step.requiresConfirmation
          ? 'Confirm'
          : step.actionType === 'highlight' || step.actionType === 'scroll'
            ? 'Show'
            : 'Run';
        btn.onclick = () => {
          currentSteps = msg.steps;
          executeStep(step, idx);
        };
        row.appendChild(btn);
        card.appendChild(row);
        stepsBox.appendChild(card);
      });
      bubble.appendChild(stepsBox);
    }

    if (msg.citations?.length) {
      const citeBox = document.createElement('div');
      citeBox.className = 'sp-citations';
      msg.citations.forEach((c) => {
        const a = document.createElement('a');
        a.className = 'sp-cite-link';
        a.href = c.url;
        a.textContent = `Source: ${c.title} — ${c.heading}`;
        citeBox.appendChild(a);
      });
      bubble.appendChild(citeBox);
    }

    $messages.appendChild(bubble);
    $messages.scrollTop = $messages.scrollHeight;
  }

  function refreshDynamicChips() {
    const snap = extractPageSnapshot();
    const imgCount = snap.media?.images?.length || 0;
    const vidCount = snap.media?.videos?.length || 0;
    const docCount = snap.documents?.length || 0;
    $pageLabel.textContent = `[CTRL:${snap.elements.length} | IMG:${imgCount} | VID:${vidCount} | DOC:${docCount}] ${snap.title}`;
    $chips.innerHTML = '';

    const suggestions = [];
    if (snap.headings[0]) suggestions.push(`Explain ${snap.headings[0].text}`);
    const navLink = snap.elements.find((e) => e.kind === 'link' && e.landmark === 'nav');
    if (navLink) suggestions.push(`Go to ${navLink.label}`);
    const searchEl = snap.elements.find((e) => e.kind === 'input');
    if (searchEl) suggestions.push(`How do I use ${searchEl.label}?`);

    suggestions.slice(0, 3).forEach((text) => {
      const chip = document.createElement('button');
      chip.className = 'sp-chip';
      chip.type = 'button';
      chip.textContent = text;
      chip.onclick = () => askAssistant(text);
      $chips.appendChild(chip);
    });
  }

  async function askAssistant(queryText, resumePlan = false) {
    if (!resumePlan) {
      renderMessage({ role: 'user', text: queryText });
    }

    const thinkingBubble = document.createElement('div');
    thinkingBubble.className = 'sp-msg assistant';
    thinkingBubble.textContent = 'Analyzing page structure and site knowledge...';
    $messages.appendChild(thinkingBubble);
    $messages.scrollTop = $messages.scrollHeight;

    try {
      const snapshot = extractPageSnapshot();
      const data = await apiRequest('/api/assist', 'POST', {
        siteId,
        sessionId,
        query: queryText,
        modePreference,
        resumePlan,
        snapshot,
      });
      thinkingBubble.remove();

      currentSteps = data.steps || [];
      activeStepIndex = currentSteps.length ? 0 : -1;

      renderMessage({
        role: 'assistant',
        text: data.answer || 'No response generated.',
        citations: data.citations || [],
        highlightTarget: data.highlightTarget || null,
        steps: currentSteps,
      });

      if (data.mode === 'act' && currentSteps.length > 0) {
        executeStep(currentSteps[0], 0);
      } else if (data.mode === 'guide' && currentSteps.length > 0) {
        executeStep(currentSteps[0], 0);
      } else if (data.highlightTarget?.selector) {
        highlightSelector(
          data.highlightTarget.selector,
          data.highlightTarget.message || data.highlightTarget.label,
          'Relevant Section'
        );
      }
    } catch (err) {
      thinkingBubble.textContent = `Assistant error: ${err.message}`;
    }
  }

  // Event wiring
  function renderLiveAssetsTab() {
    const snap = extractPageSnapshot();
    const esc = (s) =>
      String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const controlsHtml = snap.elements.slice(0, 12).map((el) => `
      <div class="sp-asset-item">
        <span class="sp-asset-label">[${esc(el.kind)}] ${esc(el.label)}</span>
        <button class="sp-step-btn" type="button" data-hl-sel="${esc(el.selector)}" data-hl-msg="${esc(el.label)}">Spot</button>
      </div>`).join('');

    const imgs = snap.media?.images || [];
    const vids = snap.media?.videos || [];
    const docs = snap.documents || [];
    const tbls = snap.tables || [];

    $assetsPane.innerHTML = `
      <div class="sp-card-glass">
        <h4>Interactive Controls (${snap.elements.length})</h4>
        ${controlsHtml || '<div>No visible controls detected.</div>'}
      </div>
      <div class="sp-card-glass">
        <h4>Media (${imgs.length} images · ${vids.length} videos)</h4>
        ${imgs.slice(0, 6).map((i) => `<div class="sp-asset-item"><span class="sp-asset-label">IMG: ${esc(i.alt || i.src)}</span><a class="sp-cite-link" href="${esc(i.src)}" target="_blank">Open</a></div>`).join('') || ''}
        ${vids.slice(0, 4).map((v) => `<div class="sp-asset-item"><span class="sp-asset-label">VID: ${esc(v.title)}</span><a class="sp-cite-link" href="${esc(v.src)}" target="_blank">Open</a></div>`).join('') || ''}
        ${imgs.length === 0 && vids.length === 0 ? '<div>No images or videos on current view.</div>' : ''}
      </div>
      <div class="sp-card-glass">
        <h4>Documents &amp; Tables (${docs.length} docs · ${tbls.length} tables)</h4>
        ${docs.slice(0, 6).map((d) => `<div class="sp-asset-item"><span class="sp-asset-label">[${esc(d.ext.toUpperCase())}] ${esc(d.label)}</span><a class="sp-cite-link" href="${esc(d.url)}" target="_blank">Open</a></div>`).join('') || ''}
        ${tbls.slice(0, 4).map((t) => `<div class="sp-asset-item"><span class="sp-asset-label">TBL: ${esc(t.caption || t.headers.join(', ') || `${t.rowCount} rows`)}</span></div>`).join('') || ''}
        ${docs.length === 0 && tbls.length === 0 ? '<div>No documents or tables on current view.</div>' : ''}
      </div>
    `;

    $assetsPane.querySelectorAll('[data-hl-sel]').forEach((btn) => {
      btn.onclick = () => {
        highlightSelector(
          btn.getAttribute('data-hl-sel'),
          btn.getAttribute('data-hl-msg'),
          'DOM Target'
        );
      };
    });
  }

  $launcher.onclick = () => {
    const isOpen = $panel.classList.toggle('open');
    sessionStorage.setItem(HUD_OPEN_KEY, isOpen ? '1' : '0');
    if (isOpen) {
      refreshDynamicChips();
      syncLiveDomToBackend();
      $input.focus();
    }
  };
  $close.onclick = () => {
    $panel.classList.remove('open');
    sessionStorage.setItem(HUD_OPEN_KEY, '0');
  };

  let opacityStep = 0; // 0 = translucent (default), 1 = ghost, 2 = solid
  $opacityBtn.onclick = () => {
    opacityStep = (opacityStep + 1) % 3;
    $panel.classList.remove('ghost', 'solid');
    if (opacityStep === 1) $panel.classList.add('ghost');
    if (opacityStep === 2) $panel.classList.add('solid');
  };

  shadow.querySelectorAll('.sp-func-tab').forEach((tab) => {
    tab.onclick = () => {
      const target = tab.getAttribute('data-tab');
      shadow.querySelectorAll('.sp-func-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      shadow.getElementById('spViewChat').classList.toggle('active', target === 'chat');
      shadow.getElementById('spViewAssets').classList.toggle('active', target === 'assets');
      shadow.getElementById('spViewOps').classList.toggle('active', target === 'ops');
      if (target === 'assets') renderLiveAssetsTab();
    };
  });

  function pollJobUntilDone(jobId) {
    const timer = setInterval(async () => {
      try {
        const res = await apiRequest(`/api/jobs/${encodeURIComponent(jobId)}`, 'GET');
        const job = res.job;
        if (!job) {
          clearInterval(timer);
          return;
        }
        $opsStatus.textContent = `[${job.status.toUpperCase()}] ${job.id} · pages=${job.progress.pagesDone} · img=${job.extracted.images} doc=${job.extracted.documents} email=${job.extracted.emails}`;
        if (['completed', 'failed', 'cancelled'].includes(job.status)) {
          clearInterval(timer);
          if (job.type === 'scrape' && job.status === 'completed') {
            renderMessage({
              role: 'assistant',
              text: `[BG SCRAPE DONE] ${job.siteId}: ${job.result?.pagesIndexed || job.progress.pagesDone} pages, ${job.extracted.controls} controls, ${job.extracted.images} images, ${job.extracted.videos} videos, ${job.extracted.documents} docs, ${job.extracted.emails} emails, ${job.extracted.phones} phones.`,
            }, true);
          } else if (job.type === 'command' && job.status === 'completed') {
            renderMessage({
              role: 'assistant',
              text: `[BG COMMAND RESULT] ${job.result?.answer || 'Done.'}`,
              citations: job.result?.citations || [],
              steps: job.result?.steps || [],
            }, true);
          } else if (job.status === 'failed') {
            renderMessage({ role: 'assistant', text: `[BG JOB FAILED] ${job.error || 'Unknown error'}` }, true);
          }
          renderBgJobsPane();
        }
      } catch {
        clearInterval(timer);
      }
    }, 2000);
  }

  async function renderBgJobsPane() {
    const pane = shadow.getElementById('spBgJobsPane');
    if (!pane) return;
    try {
      const res = await apiRequest('/api/jobs', 'GET');
      const jobs = (res.jobs || []).slice(0, 5);
      pane.innerHTML = jobs
        .map(
          (j) => `<div class="sp-asset-item">
            <span class="sp-asset-label">[${j.status.toUpperCase()}] ${j.type}:${j.siteId} (${j.progress.pagesDone}p)</span>
            <span style="color:#FDBA74;font-size:10px;">img:${j.extracted.images} doc:${j.extracted.documents}</span>
          </div>`
        )
        .join('');
    } catch {}
  }

  shadow.getElementById('spBgCrawlBtn').onclick = async () => {
    $opsStatus.textContent = `[BG] Starting background scrape on ${window.location.origin}...`;
    try {
      const res = await apiRequest('/api/jobs/crawl', 'POST', {
        url: window.location.href,
        siteId,
        maxPages: 15,
        maxDepth: 2,
      });
      $opsStatus.textContent = `[RUNNING] ${res.job.id} scraping in background...`;
      renderBgJobsPane();
      pollJobUntilDone(res.job.id);
    } catch (err) {
      $opsStatus.textContent = `[ERR] ${err.message}`;
    }
  };

  shadow.getElementById('spBgJobsBtn').onclick = renderBgJobsPane;

  shadow.getElementById('spCrawlDomainBtn').onclick = async () => {
    $opsStatus.textContent = `[CRAWLING] Indexing ${window.location.origin}...`;
    try {
      const res = await apiRequest('/api/sites/index', 'POST', {
        url: window.location.href,
        siteId,
        maxPages: 20,
      });
      $opsStatus.textContent = `[INDEXED] ${res.pagesIndexed} pages mapped for ${res.siteId}`;
    } catch (err) {
      $opsStatus.textContent = `[ERR] ${err.message}`;
    }
  };

  shadow.getElementById('spServerInfoBtn').onclick = async () => {
    $opsStatus.textContent = '[PROBING] Resolving server location & host metadata...';
    try {
      const [srv, tgt] = await Promise.all([
        apiRequest('/api/server-info', 'GET'),
        apiRequest(`/api/inspect-target?url=${encodeURIComponent(window.location.href)}`, 'GET'),
      ]);
      const loc = tgt.location?.city
        ? `${tgt.location.city}, ${tgt.location.country}`
        : tgt.location?.label || 'Local';
      $opsStatus.textContent = `Target: ${tgt.ip} (${loc}) · HTTP ${tgt.httpStatus ?? 'n/a'}\nSitePilot: ${srv.baseUrl} (${srv.hostname})`;
    } catch (err) {
      $opsStatus.textContent = `[ERR] ${err.message}`;
    }
  };

  shadow.getElementById('spRescanDomBtn').onclick = async () => {
    lastIngestedSignature = '';
    await syncLiveDomToBackend();
    refreshDynamicChips();
    renderLiveAssetsTab();
    $opsStatus.textContent = `[SYNCED] Live DOM snapshot updated at ${new Date().toLocaleTimeString()}`;
  };

  shadow.getElementById('spOpenConsoleBtn').onclick = () => {
    window.open(`${apiBase}/console`, '_blank');
  };

  shadow.getElementById('spClearChatBtn').onclick = () => {
    sessionStorage.removeItem(MESSAGES_KEY);
    $messages.innerHTML = '';
    renderMessage({ role: 'assistant', text: 'Session cleared. Ready for next command.' }, true);
    $opsStatus.textContent = '[CLEARED] Chat session reset.';
  };

  shadow.querySelectorAll('.sp-mode-btn').forEach((btn) => {
    btn.onclick = () => {
      shadow.querySelectorAll('.sp-mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      modePreference = btn.getAttribute('data-mode');
    };
  });

  $form.onsubmit = (e) => {
    e.preventDefault();
    const val = $input.value.trim();
    if (!val) return;
    $input.value = '';
    askAssistant(val);
  };

  // Auto-open translucent HUD when injected via extension or kept open across page navigation
  if ((isExtensionContext && !scriptEl) || sessionStorage.getItem(HUD_OPEN_KEY) === '1') {
    $panel.classList.add('open');
    sessionStorage.setItem(HUD_OPEN_KEY, '1');
  }

  // Restore history & check cross-page active plan on load
  const storedMsgs = loadStoredMessages();
  if (storedMsgs.length === 0) {
    renderMessage(
      {
        role: 'assistant',
        text: 'Ready. Try: "explore this page", "open tab google.com", "scroll down", "server location", or ask anything about this site.',
      },
      true
    );
  } else {
    storedMsgs.forEach((m) => renderMessage(m, false));
  }

  // Hook SPA navigation + DOM mutations
  const origPushState = history.pushState;
  history.pushState = function () {
    origPushState.apply(this, arguments);
    setTimeout(() => {
      refreshDynamicChips();
      syncLiveDomToBackend();
    }, 250);
  };
  window.addEventListener('popstate', () => {
    setTimeout(() => {
      refreshDynamicChips();
      syncLiveDomToBackend();
    }, 250);
  });

  let initializedReady = false;
  function initWidgetOnReady() {
    if (initializedReady) return;
    initializedReady = true;

    if (isExtensionContext) {
      try {
        chrome.runtime.sendMessage({ type: 'SITEPILOT_REGISTER_TAB' }, () => {});
      } catch {}
    }

    refreshDynamicChips();
    syncLiveDomToBackend();

    const pendingRaw = sessionStorage.getItem(PENDING_KEY);
    if (pendingRaw) {
      sessionStorage.removeItem(PENDING_KEY);
      $panel.classList.add('open');
      sessionStorage.setItem(HUD_OPEN_KEY, '1');
      setTimeout(() => askAssistant('', true), 300);
    }
  }

  window.addEventListener('DOMContentLoaded', initWidgetOnReady);
  if (document.readyState !== 'loading') {
    initWidgetOnReady();
  }
})();
