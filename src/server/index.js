import { createApp } from './app.js';

const app = createApp();
const { port, host } = app.config;

app.server.listen(port, host, async () => {
  const baseUrl = `http://${host}:${port}`;
  console.log(`SitePilot Universal Website Assistant running at ${baseUrl}`);
  console.log(`- Inspector Console: ${baseUrl}/console`);
  console.log(`- Embeddable Script: ${baseUrl}/widget/sitepilot.js`);
  console.log(`- Demo 1 (E-Commerce): ${baseUrl}/demo/shop/index.html`);
  console.log(`- Demo 2 (Healthcare): ${baseUrl}/demo/clinic/index.html`);
  console.log(`- Demo 3 (Developer Docs): ${baseUrl}/demo/docs/index.html`);

  // Pre-index the three diverse demo sites so cross-page navigation & Q&A work immediately.
  try {
    await app.crawler.crawlSite(`${baseUrl}/demo/shop/index.html`, {
      siteId: 'demo-shop',
      pathPrefix: '/demo/shop/',
    });
    await app.crawler.crawlSite(`${baseUrl}/demo/clinic/index.html`, {
      siteId: 'demo-clinic',
      pathPrefix: '/demo/clinic/',
    });
    await app.crawler.crawlSite(`${baseUrl}/demo/docs/index.html`, {
      siteId: 'demo-docs',
      pathPrefix: '/demo/docs/',
    });
    console.log('Pre-indexed all 3 diverse demo sites into SQLite FTS5 knowledge graph.');
  } catch (err) {
    console.warn('Demo pre-index warning:', err.message);
  }
});
