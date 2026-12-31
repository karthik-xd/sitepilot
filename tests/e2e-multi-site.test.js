import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/server/app.js';

test('Universal assistant crawls and operates across 3 diverse websites without hardcoding', async () => {
  const app = createApp({ dbPath: ':memory:', port: 0, llmProvider: 'local' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Crawl all three diverse demo sites via the generic /api/sites/index endpoint
    for (const [siteId, entry] of [
      ['demo-shop', '/demo/shop/index.html'],
      ['demo-clinic', '/demo/clinic/index.html'],
      ['demo-docs', '/demo/docs/index.html'],
    ]) {
      const idxRes = await fetch(`${baseUrl}/api/sites/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: `${baseUrl}${entry}`,
          siteId,
          pathPrefix: entry.replace('index.html', ''),
        }),
      }).then((r) => r.json());

      assert.equal(idxRes.pagesIndexed, 3, `Expected 3 pages indexed for ${siteId}`);
    }

    // 2. Grounded Q&A on E-Commerce site (retrieves from /demo/shop/returns.html while user is on catalog)
    const shopQa = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-shop-1',
        query: 'What is your return window and warranty?',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere — Catalog',
          elements: [
            { kind: 'link', label: 'Shipping & Returns', href: `${baseUrl}/demo/shop/returns.html`, selector: 'a[href="/demo/shop/returns.html"]', landmark: 'nav' },
            { kind: 'input', label: 'Search products', selector: '#shopSearch', landmark: 'main' },
          ],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(shopQa.mode, 'answer');
    assert.match(shopQa.answer, /30 calendar days|24-month|2-year/i);
    assert.ok(shopQa.citations.some((c) => c.url.endsWith('/returns.html')));

    // 3. Autonomous search action on ShopSphere live DOM
    const shopAct = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-shop-2',
        query: 'search for AeroBuds',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere — Catalog',
          elements: [
            { kind: 'input', type: 'search', name: 'search', label: 'Search products', selector: '#shopSearch', landmark: 'main' },
            { kind: 'button', label: 'Filter Catalog', selector: '#applyFilterBtn', landmark: 'main' },
          ],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(shopAct.mode, 'act');
    assert.equal(shopAct.steps[0].actionType, 'type');
    assert.equal(shopAct.steps[0].targetSelector, '#shopSearch');
    assert.equal(shopAct.steps[0].value, 'AeroBuds');

    // 4. Cross-page navigation + continuation on Healthcare site
    const clinicNav = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-clinic',
        sessionId: 's-clinic-1',
        query: 'take me to book appointment',
        snapshot: {
          url: `${baseUrl}/demo/clinic/index.html`,
          origin: baseUrl,
          title: 'MediCare Clinic — Home & Specialists',
          elements: [
            { kind: 'link', label: 'Book Appointment', href: `${baseUrl}/demo/clinic/appointments.html`, selector: 'a[href="/demo/clinic/appointments.html"]', landmark: 'nav' },
          ],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(clinicNav.mode, 'act');
    assert.ok(clinicNav.steps.some((s) => s.expectsNavigation && s.targetUrl.endsWith('/appointments.html')));

    // Simulate landing on appointments.html and resuming active cross-page plan
    const clinicResume = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-clinic',
        sessionId: 's-clinic-1',
        resumePlan: true,
        query: '',
        snapshot: {
          url: `${baseUrl}/demo/clinic/appointments.html`,
          origin: baseUrl,
          title: 'MediCare Clinic — Book Appointment',
          elements: [
            { kind: 'input', label: 'Patient Full Name', selector: '#patientName', landmark: 'form' },
            { kind: 'button', label: 'Confirm Appointment Booking', selector: '#confirmBookingBtn', landmark: 'form' },
          ],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(clinicResume.mode, 'act');
    assert.ok(clinicResume.steps.some((s) => s.targetSelector === '#confirmBookingBtn' && s.requiresConfirmation === true));

    // 5. Live SPA DOM ingestion & retrieval on Developer Docs site
    const ingestRes = await fetch(`${baseUrl}/api/sites/ingest-dom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-docs',
        snapshot: {
          url: `${baseUrl}/demo/docs/live-release-notes`,
          origin: baseUrl,
          title: 'CloudDocs — Release Notes',
          sections: [
            {
              heading: 'v3.4 Streaming Webhooks',
              landmark: 'main',
              content: 'CloudDocs v3.4 introduced SSE streaming responses with a 5000ms heartbeat interval.',
              selector: '#v34',
            },
          ],
          elements: [],
          navEdges: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(ingestRes.ok, true);

    const docsQa = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-docs',
        sessionId: 's-docs-1',
        query: 'What is the webhook signature header and retry schedule?',
        snapshot: {
          url: `${baseUrl}/demo/docs/index.html`,
          origin: baseUrl,
          title: 'CloudDocs — Platform Overview',
          elements: [],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(docsQa.mode, 'answer');
    assert.match(docsQa.answer, /HMAC-SHA256|X-CloudDocs-Signature|exponential backoff/i);

    // 6. Guide mode & Clarify mode verification
    const docsGuide = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-docs',
        sessionId: 's-docs-2',
        query: 'How do I generate a sandbox API key?',
        snapshot: {
          url: `${baseUrl}/demo/docs/index.html`,
          origin: baseUrl,
          title: 'CloudDocs — Platform Overview',
          elements: [
            { kind: 'link', label: 'Authentication & API Keys', href: `${baseUrl}/demo/docs/auth.html`, selector: 'a[href="/demo/docs/auth.html"]', landmark: 'nav' },
          ],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(docsGuide.mode, 'guide');
    assert.ok(docsGuide.steps.length >= 1);
    assert.ok(docsGuide.steps.some((s) => s.targetUrl && s.targetUrl.endsWith('/auth.html')));

    const clarifyRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-docs',
        sessionId: 's-docs-3',
        query: 'zxqymn nonexistent quantum feature',
        snapshot: {
          url: `${baseUrl}/demo/docs/index.html`,
          origin: baseUrl,
          title: 'CloudDocs — Platform Overview',
          elements: [],
          sections: [],
        },
      }),
    }).then((r) => r.json());

    assert.equal(clarifyRes.mode, 'clarify');
    assert.equal(clarifyRes.citations.length, 0);

    // 7. Browser control, open tab, in-page exploration, and server discovery APIs
    const openTabRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-ctrl-1',
        query: 'open tab example.org',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
      }),
    }).then((r) => r.json());
    assert.equal(openTabRes.mode, 'act');
    assert.equal(openTabRes.steps[0].actionType, 'open_tab');
    assert.equal(openTabRes.steps[0].targetUrl, 'https://example.org');

    const exploreRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-ctrl-2',
        query: 'explore this page',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere — Catalog',
          landmarks: ['header', 'nav', 'main'],
          headings: [{ level: 1, text: 'Tech Essentials', selector: 'h1' }],
          elements: [{ kind: 'button', label: 'Filter Catalog', selector: '#applyFilterBtn', landmark: 'main' }],
          media: { images: [{ src: 'a.png', alt: 'Logo' }], videos: [] },
          documents: [],
          tables: [],
          sections: [],
        },
      }),
    }).then((r) => r.json());
    assert.equal(exploreRes.mode, 'guide');
    assert.equal(exploreRes.intent, 'explore_page');
    assert.match(exploreRes.answer, /1 controls, 1 images/);

    const scrollRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-ctrl-3',
        query: 'scroll down',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
      }),
    }).then((r) => r.json());
    assert.equal(scrollRes.steps[0].actionType, 'scroll_dir');
    assert.equal(scrollRes.steps[0].value, 'down');

    const srvInfo = await fetch(`${baseUrl}/api/server-info`).then((r) => r.json());
    assert.equal(srvInfo.ok, true);
    assert.ok(srvInfo.hostname);

    const tgtInfo = await fetch(`${baseUrl}/api/inspect-target?url=${encodeURIComponent(`${baseUrl}/demo/shop/index.html`)}`).then((r) => r.json());
    assert.equal(tgtInfo.ok, true);
    assert.equal(tgtInfo.httpStatus, 200);
    assert.equal(tgtInfo.isLocal, true);

    // 8. Natural phrasing + typos from real-world portal usage
    for (const q of [
      'find the location of the server',
      'find location of this server',
      'loaction accourding to u',
    ]) {
      const res = await fetch(`${baseUrl}/api/assist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: 'demo-shop',
          sessionId: 's-nat-1',
          query: q,
          snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
        }),
      }).then((r) => r.json());
      assert.equal(res.intent, 'inspect_server', `Expected inspect_server for "${q}"`);
    }

    const capRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-nat-2',
        query: 'then what u can do',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', headings: [{ text: 'Catalog' }], elements: [], sections: [] },
      }),
    }).then((r) => r.json());
    assert.equal(capRes.intent, 'capabilities_and_page_overview');

    const understandRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-nat-3',
        query: 'can u help me understant this webpage',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', headings: [{ text: 'Catalog' }], elements: [], sections: [{ heading: 'Catalog', content: 'Online electronics catalog.' }] },
      }),
    }).then((r) => r.json());
    assert.equal(understandRes.intent, 'explore_page');

    // 9. Regression tests for exact real-world transcript phrases
    for (const q of ['explain this webpage functions', 'bro help to understand this weppage']) {
      const r = await fetch(`${baseUrl}/api/assist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: 'demo-shop',
          sessionId: 's-reg-1',
          query: q,
          snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', headings: [{ text: 'Catalog' }], elements: [{ kind: 'link', label: 'HOME', selector: 'a.home' }], sections: [{ heading: 'Catalog', content: 'Online electronics catalog.' }] },
        }),
      }).then((x) => x.json());
      assert.equal(r.intent, 'explore_page', `Expected explore_page for "${q}"`);
    }

    const imgExtract = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-reg-2',
        query: 'extract images from this webpage',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere',
          elements: [],
          media: { images: [{ src: 'https://img.test/hero.png', alt: 'Hero Banner' }], videos: [] },
          sections: [],
        },
      }),
    }).then((x) => x.json());
    assert.equal(imgExtract.intent, 'extract_images');
    assert.match(imgExtract.answer, /hero\.png/);

    const openHomeRes = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-reg-3',
        query: 'can u open HOME',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere',
          elements: [{ kind: 'link', label: 'HOME', href: `${baseUrl}/demo/shop/index.html`, selector: 'a.home', landmark: 'nav' }],
          sections: [],
        },
      }),
    }).then((x) => x.json());
    assert.equal(openHomeRes.mode, 'act');
    assert.equal(openHomeRes.steps[0].actionType, 'click');
    assert.equal(openHomeRes.steps[0].targetLabel, 'HOME');

    const contactExtract = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-reg-4',
        query: 'extract one number and email',
        snapshot: {
          url: `${baseUrl}/demo/shop/index.html`,
          origin: baseUrl,
          title: 'ShopSphere',
          elements: [],
          sections: [{ heading: 'Contact', content: 'Call +91-422-26850001 or email support@shopsphere.test for help.' }],
        },
      }),
    }).then((x) => x.json());
    assert.equal(contactExtract.intent, 'extract_contacts');
    assert.match(contactExtract.answer, /\+91-422-26850001/);
    assert.match(contactExtract.answer, /support@shopsphere\.test/);

    // 10. Background scraping & background command queue APIs + intents
    const bgCrawlIntent = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-bg-1',
        query: 'background scrape https://example.com',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
      }),
    }).then((x) => x.json());
    assert.equal(bgCrawlIntent.intent, 'bg_crawl');
    assert.equal(bgCrawlIntent.steps[0].actionType, 'bg_crawl');

    const bgCmdIntent = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-bg-2',
        query: 'in background find return window policy',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
      }),
    }).then((x) => x.json());
    assert.equal(bgCmdIntent.intent, 'bg_command');
    assert.equal(bgCmdIntent.steps[0].actionType, 'bg_command');

    const bgTabIntent = await fetch(`${baseUrl}/api/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: 'demo-shop',
        sessionId: 's-bg-3',
        query: 'open background tab example.com',
        snapshot: { url: `${baseUrl}/demo/shop/index.html`, origin: baseUrl, title: 'ShopSphere', elements: [], sections: [] },
      }),
    }).then((x) => x.json());
    assert.equal(bgTabIntent.intent, 'open_background_tab');
    assert.equal(bgTabIntent.steps[0].value, 'background');

    const crawlJobResp = await fetch(`${baseUrl}/api/jobs/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${baseUrl}/demo/clinic/index.html`, siteId: 'bg-clinic', pathPrefix: '/demo/clinic/', maxPages: 3 }),
    }).then((x) => x.json());
    assert.equal(crawlJobResp.ok, true);
    assert.ok(crawlJobResp.job.id);

    // Poll background crawl job until complete
    let finishedCrawl = crawlJobResp.job;
    for (let i = 0; i < 20 && (finishedCrawl.status === 'queued' || finishedCrawl.status === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 50));
      finishedCrawl = (await fetch(`${baseUrl}/api/jobs/${crawlJobResp.job.id}`).then((x) => x.json())).job;
    }
    assert.equal(finishedCrawl.status, 'completed');
    assert.equal(finishedCrawl.result.pagesIndexed, 3);

    const cmdJobResp = await fetch(`${baseUrl}/api/jobs/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteId: 'demo-shop', query: 'What is the return window?' }),
    }).then((x) => x.json());
    assert.equal(cmdJobResp.ok, true);

    let finishedCmd = cmdJobResp.job;
    for (let i = 0; i < 20 && (finishedCmd.status === 'queued' || finishedCmd.status === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 50));
      finishedCmd = (await fetch(`${baseUrl}/api/jobs/${cmdJobResp.job.id}`).then((x) => x.json())).job;
    }
    assert.equal(finishedCmd.status, 'completed');
    assert.match(finishedCmd.result.answer, /30 calendar days/i);

    // 11. Verify Site Graph API
    const graphRes = await fetch(`${baseUrl}/api/sites/demo-docs/graph`).then((r) => r.json());
    assert.ok(graphRes.pages.length >= 4);
    assert.ok(graphRes.edges.length >= 3);
  } finally {
    await app.close();
  }
});
