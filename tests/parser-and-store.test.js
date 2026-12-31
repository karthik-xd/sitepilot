import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHtmlDocument } from '../src/crawler/html-parser.js';
import { SiteKnowledgeStore } from '../src/storage/db.js';
import { HybridRetriever } from '../src/retrieval/retriever.js';

test('parseHtmlDocument extracts landmarks, headings, chunks, controls, and nav edges', () => {
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>Acme Support Portal</title>
        <meta name="description" content="Help center and billing portal" />
      </head>
      <body>
        <header>
          <nav>
            <a href="/pricing">Pricing Plans</a>
            <a href="https://external.example.com">External</a>
          </nav>
        </header>
        <main>
          <h1>Billing &amp; Refunds</h1>
          <section id="refund-policy">
            <h2>Refund Policy</h2>
            <p>Annual subscriptions may be refunded within 14 days of purchase by contacting billing support.</p>
          </section>
          <form id="ticketForm" action="/support" method="POST">
            <input id="emailInput" name="email" type="email" placeholder="Work email" />
            <button id="submitTicket" type="submit">Submit Support Ticket</button>
          </form>
        </main>
      </body>
    </html>
  `;

  const parsed = parseHtmlDocument(html, 'https://acme.test/help');
  assert.equal(parsed.title, 'Acme Support Portal');
  assert.equal(parsed.description, 'Help center and billing portal');
  assert.ok(parsed.landmarks.includes('nav'));
  assert.ok(parsed.landmarks.includes('main'));
  assert.ok(parsed.headings.some((h) => h.text === 'Refund Policy'));
  assert.ok(parsed.chunks.some((c) => c.content.includes('14 days of purchase')));
  assert.ok(parsed.elements.some((e) => e.selector === '#emailInput' && e.kind === 'input'));
  assert.ok(parsed.elements.some((e) => e.selector === '#submitTicket' && e.kind === 'button'));
  // Only internal links should be retained in internalLinks & navEdges
  assert.deepEqual(parsed.internalLinks, ['https://acme.test/pricing']);
  assert.equal(parsed.navEdges.length, 1);
  assert.equal(parsed.navEdges[0].edgeType, 'nav_link');
});

test('parseHtmlDocument extracts images, videos, audio, documents, tables, and JSON-LD metadata', () => {
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>Media &amp; Docs Hub</title>
        <meta property="og:title" content="Media Hub OG" />
        <script type="application/ld+json">{"@type":"Organization","name":"Acme"}</script>
      </head>
      <body>
        <main>
          <h1>Resources</h1>
          <img src="/assets/architecture.png" alt="System architecture diagram" width="800" height="450" />
          <video poster="/assets/thumb.jpg" title="Product Walkthrough">
            <source src="/assets/demo.mp4" type="video/mp4" />
          </video>
          <iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="Tutorial Video"></iframe>
          <audio src="/assets/podcast.mp3" title="Founder Interview"></audio>
          <a href="/files/annual-report-2026.pdf">Download Annual Report</a>
          <table>
            <caption>Quarterly Metrics</caption>
            <tr><th>Quarter</th><th>Users</th></tr>
            <tr><td>Q1</td><td>12,000</td></tr>
          </table>
          <a href="/details">Read more details</a>
        </main>
      </body>
    </html>
  `;

  const parsed = parseHtmlDocument(html, 'https://acme.test/resources');
  assert.equal(parsed.media.images.length, 1);
  assert.equal(parsed.media.images[0].alt, 'System architecture diagram');
  assert.equal(parsed.media.videos.length, 2);
  assert.equal(parsed.media.audio.length, 1);
  assert.equal(parsed.documents.length, 1);
  assert.equal(parsed.documents[0].ext, 'pdf');
  assert.equal(parsed.tables.length, 1);
  assert.deepEqual(parsed.tables[0].headers, ['Quarter', 'Users']);
  assert.equal(parsed.metadata.og['og:title'], 'Media Hub OG');
  assert.deepEqual(parsed.metadata.jsonLdTypes, ['Organization']);
  // Content links inside <main> should be tagged 'link', not 'nav_link'
  assert.equal(parsed.navEdges.length, 1);
  assert.equal(parsed.navEdges[0].edgeType, 'link');
});

test('SiteKnowledgeStore FTS5 + HybridRetriever returns grounded site-wide and live chunks', () => {
  const store = new SiteKnowledgeStore(':memory:');
  const parsed = parseHtmlDocument(
    `<html><head><title>FAQ</title></head><body><main>
      <h1>Shipping Rules</h1>
      <p>Standard delivery takes 3-5 business days and is free above $75.</p>
    </main></body></html>`,
    'https://shop.test/faq'
  );

  store.upsertPage({
    siteId: 'shop_test',
    origin: parsed.origin,
    url: parsed.url,
    path: parsed.path,
    title: parsed.title,
    description: parsed.description,
    headings: parsed.headings,
    landmarks: parsed.landmarks,
    elements: parsed.elements,
    textContent: parsed.textContent,
    chunks: parsed.chunks,
    navEdges: parsed.navEdges,
    contentHash: parsed.contentHash,
  });

  const retriever = new HybridRetriever(store);
  const res = retriever.retrieve({
    siteId: 'shop_test',
    query: 'how long does standard delivery take?',
    snapshot: {
      url: 'https://shop.test/',
      title: 'Home',
      elements: [{ kind: 'link', label: 'FAQ', href: 'https://shop.test/faq', selector: 'a[href="/faq"]', landmark: 'nav' }],
      sections: [],
    },
  });

  assert.ok(res.chunks.length >= 1);
  assert.ok(res.chunks[0].content.includes('3-5 business days'));
  assert.equal(res.chunks[0].url, 'https://shop.test/faq');
  store.close();
});
