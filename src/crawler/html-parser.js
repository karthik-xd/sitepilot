import crypto from 'node:crypto';

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'template']);
const LANDMARK_TAGS = new Set(['header', 'nav', 'main', 'aside', 'footer', 'form']);
const NAV_CHROME_LANDMARKS = new Set(['header', 'nav', 'footer', 'aside']);
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const DOC_EXT_RE = /\.(pdf|docx?|xlsx?|csv|pptx?|zip|tar|gz|txt|json|xml)(?:[?#]|$)/i;
const VIDEO_EMBED_RE = /(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|loom\.com|wistia\.|player\.)/i;

/**
 * Decode common HTML entities into plain text.
 */
export function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * Parse an HTML attribute string into a lowercase key-value map.
 */
function parseAttributes(attrString) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

/**
 * Normalize whitespace inside extracted text.
 */
function cleanText(text) {
  return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
}

/**
 * Compute a stable CSS selector hint from tag + attributes when static HTML is parsed.
 */
function buildSelectorHint(tag, attrs) {
  if (attrs.id) return `#${attrs.id}`;
  if (attrs['data-testid']) return `${tag}[data-testid="${attrs['data-testid']}"]`;
  if (attrs.name) return `${tag}[name="${attrs.name}"]`;
  if (tag === 'a' && attrs.href) return `a[href="${attrs.href}"]`;
  if (attrs['aria-label']) return `${tag}[aria-label="${attrs['aria-label']}"]`;
  return tag;
}

/**
 * Parse raw HTML into structured page metadata, headings, landmarks,
 * interactive controls, section chunks, and internal navigation links.
 */
export function parseHtmlDocument(html, pageUrl) {
  const parsedUrl = new URL(pageUrl);
  const origin = parsedUrl.origin;

  // Strip DOCTYPE and comments before tokenizing tags and text.
  const source = String(html || '')
    .replace(/<!DOCTYPE[^>]*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>|([^<]+)/g;

  let title = '';
  let description = '';
  const headings = [];
  const landmarksFound = new Set();
  const elements = [];
  const navEdges = [];
  const internalLinks = new Set();
  const chunks = [];
  const images = [];
  const videos = [];
  const audio = [];
  const documents = [];
  const tables = [];
  const metadata = { canonical: '', og: {}, jsonLdTypes: [] };

  // Pre-extract JSON-LD structured types before stripping <script> blocks
  const jsonLdRe = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch;
  while ((ldMatch = jsonLdRe.exec(source)) !== null) {
    try {
      const parsedLd = JSON.parse(ldMatch[1].trim());
      const items = Array.isArray(parsedLd) ? parsedLd : [parsedLd];
      for (const item of items) {
        if (item && item['@type']) {
          metadata.jsonLdTypes.push(String(item['@type']));
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  const stack = [];
  let skipDepth = 0;
  let activeTitle = false;
  let activeHeading = null;
  let activeInteractive = null;
  let activeSelectOptions = [];
  let activeOption = false;
  let optionText = '';
  let activeMediaTag = null; // 'video' | 'audio'
  let activeTable = null;
  let activeTableRow = null;
  let activeTableCell = null;

  let currentHeadingText = '';
  let currentHeadingSelector = '';
  let currentChunkBuffer = [];
  let currentLandmark = 'main';
  let formCounter = 0;

  const resolveMediaUrl = (raw) => {
    if (!raw || raw.startsWith('data:')) return '';
    try {
      return new URL(raw, pageUrl).toString();
    } catch {
      return raw;
    }
  };

  const flushChunk = () => {
    const content = cleanText(currentChunkBuffer.join(' '));
    if (content.length >= 20) {
      chunks.push({
        heading: currentHeadingText || title || 'Overview',
        landmark: currentLandmark,
        content,
        selectorHint: currentHeadingSelector,
      });
    }
    currentChunkBuffer = [];
  };

  let token;
  while ((token = tokenRe.exec(source)) !== null) {
    const [, isClose, rawTag, rawAttrs, textNode] = token;

    if (textNode !== undefined) {
      if (skipDepth > 0) continue;
      const t = cleanText(textNode);
      if (!t) continue;

      if (activeTitle) title += (title ? ' ' : '') + t;
      if (activeHeading) activeHeading.text += (activeHeading.text ? ' ' : '') + t;
      if (activeInteractive) activeInteractive.text += (activeInteractive.text ? ' ' : '') + t;
      if (activeOption) optionText += (optionText ? ' ' : '') + t;
      if (activeTableCell) activeTableCell.text += (activeTableCell.text ? ' ' : '') + t;
      if (activeTable && activeTable.inCaption) {
        activeTable.caption += (activeTable.caption ? ' ' : '') + t;
      }

      currentChunkBuffer.push(t);
      continue;
    }

    const tag = rawTag.toLowerCase();
    const selfClosing = rawAttrs.trim().endsWith('/') || VOID_TAGS.has(tag);

    if (!isClose) {
      if (SKIP_TAGS.has(tag)) {
        if (!selfClosing) skipDepth++;
        continue;
      }
      if (skipDepth > 0) continue;

      const attrs = parseAttributes(rawAttrs);

      if (tag === 'title') activeTitle = true;
      if (tag === 'meta') {
        const mName = (attrs.name || '').toLowerCase();
        const mProp = (attrs.property || '').toLowerCase();
        if (mName === 'description' && attrs.content) {
          description = cleanText(attrs.content);
        }
        if (mProp.startsWith('og:') && attrs.content) {
          metadata.og[mProp] = cleanText(attrs.content);
        }
      }
      if (tag === 'link' && (attrs.rel || '').toLowerCase() === 'canonical' && attrs.href) {
        metadata.canonical = resolveMediaUrl(attrs.href);
      }

      // Extract images
      if (tag === 'img') {
        const src = resolveMediaUrl(attrs.src || attrs['data-src']);
        if (src) {
          images.push({
            src,
            alt: cleanText(attrs.alt || attrs.title || ''),
            width: attrs.width || '',
            height: attrs.height || '',
            landmark: currentLandmark,
          });
        }
      }

      // Extract video / audio / embedded video iframes
      if (tag === 'video') {
        activeMediaTag = 'video';
        const src = resolveMediaUrl(attrs.src);
        if (src || attrs.poster) {
          videos.push({
            src: src || '',
            poster: resolveMediaUrl(attrs.poster),
            title: cleanText(attrs.title || attrs['aria-label'] || currentHeadingText || 'Video'),
            kind: 'html5_video',
          });
        }
      } else if (tag === 'audio') {
        activeMediaTag = 'audio';
        const src = resolveMediaUrl(attrs.src);
        if (src) {
          audio.push({
            src,
            title: cleanText(attrs.title || attrs['aria-label'] || 'Audio'),
          });
        }
      } else if (tag === 'source' && attrs.src) {
        const src = resolveMediaUrl(attrs.src);
        if (src) {
          if (activeMediaTag === 'audio' || (attrs.type || '').startsWith('audio/')) {
            audio.push({ src, title: cleanText(attrs.title || 'Audio Source'), mime: attrs.type || '' });
          } else {
            videos.push({ src, title: cleanText(attrs.title || currentHeadingText || 'Video Source'), mime: attrs.type || '', kind: 'html5_source' });
          }
        }
      } else if (tag === 'iframe' && attrs.src) {
        const src = resolveMediaUrl(attrs.src);
        if (src && VIDEO_EMBED_RE.test(src)) {
          videos.push({
            src,
            title: cleanText(attrs.title || currentHeadingText || 'Embedded Video'),
            kind: 'iframe_embed',
          });
        }
      }

      // Extract tables
      if (tag === 'table') {
        activeTable = { caption: '', headers: [], rows: [], inCaption: false };
      } else if (activeTable) {
        if (tag === 'caption') activeTable.inCaption = true;
        else if (tag === 'tr') activeTableRow = [];
        else if ((tag === 'th' || tag === 'td') && activeTableRow) {
          activeTableCell = { isHeader: tag === 'th', text: '' };
        }
      }

      if (LANDMARK_TAGS.has(tag) || attrs.role) {
        const lm = LANDMARK_TAGS.has(tag) ? tag : attrs.role;
        if (LANDMARK_TAGS.has(lm) || ['navigation', 'main', 'search', 'banner', 'contentinfo'].includes(lm)) {
          landmarksFound.add(lm);
        }
      }

      if (!selfClosing) {
        stack.push({ tag, attrs });
        if (LANDMARK_TAGS.has(tag)) {
          flushChunk();
          currentLandmark = tag;
        }
      }

      if (HEADING_TAGS.has(tag)) {
        flushChunk();
        activeHeading = {
          level: Number(tag.slice(1)),
          text: '',
          selector: buildSelectorHint(tag, attrs),
        };
      }

      if (tag === 'form') {
        formCounter++;
        elements.push({
          kind: 'form',
          tag: 'form',
          label: attrs['aria-label'] || attrs.name || attrs.id || `Form ${formCounter}`,
          action: attrs.action || '',
          method: (attrs.method || 'GET').toUpperCase(),
          selector: buildSelectorHint('form', attrs),
          landmark: currentLandmark,
        });
      }

      const isInteractive =
        tag === 'a' ||
        tag === 'button' ||
        tag === 'input' ||
        tag === 'select' ||
        tag === 'textarea' ||
        attrs.role === 'button' ||
        attrs.role === 'tab' ||
        attrs.role === 'menuitem';

      if (isInteractive) {
        const selector = buildSelectorHint(tag, attrs);
        if (selfClosing) {
          // <input> is void: register immediately.
          if ((attrs.type || '').toLowerCase() !== 'hidden') {
            elements.push({
              kind: 'input',
              tag,
              type: (attrs.type || 'text').toLowerCase(),
              name: attrs.name || '',
              label:
                attrs['aria-label'] ||
                attrs.placeholder ||
                attrs.title ||
                attrs.value ||
                attrs.name ||
                attrs.id ||
                'Input field',
              placeholder: attrs.placeholder || '',
              selector,
              landmark: currentLandmark,
            });
          }
        } else {
          activeInteractive = {
            tag,
            attrs,
            selector,
            text: '',
            landmark: currentLandmark,
          };
          if (tag === 'select') activeSelectOptions = [];
        }
      }

      if (tag === 'option' && activeInteractive?.tag === 'select') {
        activeOption = true;
        optionText = '';
      }
    } else {
      if (SKIP_TAGS.has(tag)) {
        if (skipDepth > 0) skipDepth--;
        continue;
      }
      if (skipDepth > 0) continue;

      if (tag === 'title') activeTitle = false;
      if (tag === 'video' || tag === 'audio') activeMediaTag = null;

      if (activeTable) {
        if (tag === 'caption') activeTable.inCaption = false;
        else if ((tag === 'th' || tag === 'td') && activeTableCell && activeTableRow) {
          const cellTxt = cleanText(activeTableCell.text);
          if (activeTableCell.isHeader && activeTable.rows.length === 0 && cellTxt) {
            activeTable.headers.push(cellTxt);
          }
          activeTableRow.push(cellTxt);
          activeTableCell = null;
        } else if (tag === 'tr' && activeTableRow) {
          if (activeTableRow.some(Boolean)) activeTable.rows.push(activeTableRow);
          activeTableRow = null;
        } else if (tag === 'table') {
          tables.push({
            caption: cleanText(activeTable.caption),
            headers: activeTable.headers,
            rowCount: activeTable.rows.length,
            sampleRows: activeTable.rows.slice(0, 3),
          });
          activeTable = null;
        }
      }

      if (tag === 'option' && activeOption) {
        activeOption = false;
        const optLabel = cleanText(optionText);
        if (optLabel) activeSelectOptions.push(optLabel);
      }

      if (HEADING_TAGS.has(tag) && activeHeading) {
        const hText = cleanText(activeHeading.text);
        if (hText) {
          headings.push({
            level: activeHeading.level,
            text: hText,
            selector: activeHeading.selector,
          });
          currentHeadingText = hText;
          currentHeadingSelector = activeHeading.selector;
        }
        activeHeading = null;
      }

      if (activeInteractive && activeInteractive.tag === tag) {
        const { attrs, selector, landmark } = activeInteractive;
        const label = cleanText(
          activeInteractive.text ||
            attrs['aria-label'] ||
            attrs.title ||
            attrs.placeholder ||
            attrs.name ||
            ''
        );

        let resolvedHref = '';
        if (tag === 'a' && attrs.href) {
          try {
            const target = new URL(attrs.href, pageUrl);
            if (['http:', 'https:'].includes(target.protocol)) {
              const docMatch = target.pathname.match(DOC_EXT_RE);
              if (docMatch) {
                documents.push({
                  url: target.toString(),
                  label: label || target.pathname.split('/').pop() || 'Document',
                  ext: docMatch[1].toLowerCase(),
                });
              }
              if (target.origin === origin && !docMatch) {
                target.hash = '';
                resolvedHref = target.toString();
                internalLinks.add(resolvedHref);
                if (resolvedHref !== pageUrl) {
                  navEdges.push({
                    targetUrl: resolvedHref,
                    label: label || target.pathname,
                    selector,
                    edgeType: NAV_CHROME_LANDMARKS.has(landmark) ? 'nav_link' : 'link',
                  });
                }
              }
            }
          } catch {
            // Ignore malformed hrefs (e.g., javascript:void(0))
          }
        }

        const item = {
          kind: tag === 'a' ? 'link' : tag === 'select' ? 'select' : tag === 'textarea' ? 'input' : 'button',
          tag,
          type: attrs.type || (tag === 'a' ? 'link' : tag === 'select' ? 'select' : 'button'),
          name: attrs.name || '',
          label: label || (tag === 'a' ? attrs.href || 'Link' : 'Button'),
          href: resolvedHref || attrs.href || '',
          selector,
          landmark,
        };
        if (tag === 'select' && activeSelectOptions.length > 0) {
          item.options = activeSelectOptions.slice(0, 25);
        }
        elements.push(item);
        activeInteractive = null;
        activeSelectOptions = [];
      }

      // Pop matching landmark off stack
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          if (LANDMARK_TAGS.has(tag)) {
            flushChunk();
            // Restore parent landmark if any
            const parentLandmark = [...stack.slice(0, i)].reverse().find((s) => LANDMARK_TAGS.has(s.tag));
            currentLandmark = parentLandmark ? parentLandmark.tag : 'main';
          }
          stack.splice(i, 1);
          break;
        }
      }
    }
  }

  flushChunk();

  // Split overly long chunks (> 900 chars) so retrieval snippets stay focused.
  const normalizedChunks = [];
  for (const ch of chunks) {
    if (ch.content.length <= 900) {
      normalizedChunks.push(ch);
    } else {
      const sentences = ch.content.split(/(?<=[.!?])\s+/);
      let acc = '';
      for (const s of sentences) {
        if ((acc + ' ' + s).length > 850 && acc) {
          normalizedChunks.push({ ...ch, content: acc.trim() });
          acc = s;
        } else {
          acc += (acc ? ' ' : '') + s;
        }
      }
      if (acc.trim()) normalizedChunks.push({ ...ch, content: acc.trim() });
    }
  }

  // Index searchable descriptions of extracted images, videos, documents, and tables
  const uniqueImages = deduplicateByKey(images, (i) => i.src).slice(0, 80);
  const uniqueVideos = deduplicateByKey(videos.filter((v) => v.src), (v) => v.src).slice(0, 30);
  const uniqueAudio = deduplicateByKey(audio, (a) => a.src).slice(0, 20);
  const uniqueDocs = deduplicateByKey(documents, (d) => d.url).slice(0, 50);

  const imgAltSummary = uniqueImages.map((i) => i.alt).filter(Boolean).join('; ');
  if (imgAltSummary) {
    normalizedChunks.push({
      heading: 'Images & Visual Media',
      landmark: 'main',
      content: `Page images: ${imgAltSummary}`.slice(0, 900),
      selectorHint: 'img',
    });
  }
  if (uniqueVideos.length > 0) {
    normalizedChunks.push({
      heading: 'Videos',
      landmark: 'main',
      content: `Videos on this page: ${uniqueVideos.map((v) => `${v.title} (${v.src})`).join('; ')}`.slice(0, 900),
      selectorHint: 'video, iframe',
    });
  }
  if (uniqueDocs.length > 0) {
    normalizedChunks.push({
      heading: 'Downloadable Documents',
      landmark: 'main',
      content: `Documents available: ${uniqueDocs.map((d) => `${d.label} [${d.ext.toUpperCase()}]`).join('; ')}`.slice(0, 900),
      selectorHint: 'a',
    });
  }
  if (tables.length > 0) {
    const tblSummary = tables
      .map((t) => `${t.caption || 'Data table'} (${t.headers.join(', ')}) [${t.rowCount} rows]`)
      .join('; ');
    normalizedChunks.push({
      heading: 'Tables & Structured Data',
      landmark: 'main',
      content: `Structured tables: ${tblSummary}`.slice(0, 900),
      selectorHint: 'table',
    });
  }

  const media = { images: uniqueImages, videos: uniqueVideos, audio: uniqueAudio };
  const fullText = normalizedChunks.map((c) => `${c.heading}: ${c.content}`).join('\n');
  const contentHash = crypto
    .createHash('sha256')
    .update(fullText + JSON.stringify(elements) + JSON.stringify(media) + JSON.stringify(uniqueDocs))
    .digest('hex');

  return {
    url: parsedUrl.toString(),
    path: parsedUrl.pathname + parsedUrl.search,
    origin,
    title: cleanText(title) || parsedUrl.pathname,
    description,
    headings,
    landmarks: Array.from(landmarksFound),
    elements: deduplicateElements(elements).slice(0, 150),
    media,
    documents: uniqueDocs,
    tables: tables.slice(0, 20),
    metadata,
    chunks: normalizedChunks,
    navEdges,
    internalLinks: Array.from(internalLinks),
    textContent: fullText.slice(0, 30000),
    contentHash,
  };
}

function deduplicateByKey(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const k = keyFn(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

function deduplicateElements(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    const key = `${el.kind}|${el.selector}|${el.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(el);
  }
  return out;
}
