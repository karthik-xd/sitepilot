const $apiBase = document.getElementById('apiBase');
const $extStatus = document.getElementById('extStatus');
const $log = document.getElementById('logBox');

async function loadSettings() {
  const res = await chrome.storage.local.get(['apiBase']);
  if (res.apiBase) $apiBase.value = res.apiBase;
  checkBackend();
}

async function checkBackend() {
  const apiBase = $apiBase.value.trim().replace(/\/$/, '');
  await chrome.storage.local.set({ apiBase });
  chrome.runtime.sendMessage({ type: 'SITEPILOT_API', apiBase, path: '/api/health' }, (resp) => {
    if (resp && resp.ok) {
      $extStatus.textContent = `[ONLINE:${resp.data.sitesCount}]`;
      $extStatus.style.color = '#22C55E';
    } else {
      $extStatus.textContent = '[OFFLINE]';
      $extStatus.style.color = '#F97316';
    }
  });
}

$apiBase.addEventListener('change', checkBackend);

document.getElementById('injectBtn').addEventListener('click', async () => {
  const apiBase = $apiBase.value.trim().replace(/\/$/, '');
  await chrome.storage.local.set({ apiBase });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  $log.textContent = '[INJECTING] Mounting SitePilot Shadow DOM...';
  try {
    await chrome.runtime.sendMessage({ type: 'SITEPILOT_REGISTER_TAB', tabId: tab.id });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js'],
    });
    $log.textContent = `[ACTIVE] SitePilot mounted & auto-following on ${new URL(tab.url).host}`;
  } catch (err) {
    $log.textContent = `[ERR] ${err.message}`;
  }
});

document.getElementById('disableBtn').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  await chrome.runtime.sendMessage({ type: 'SITEPILOT_UNREGISTER_TAB', tabId: tab.id });
  $log.textContent = '[STOPPED] Auto-follow disabled for this tab.';
});

document.getElementById('crawlBtn').addEventListener('click', async () => {
  const apiBase = $apiBase.value.trim().replace(/\/$/, '');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) return;

  $log.textContent = `[CRAWLING] Indexing ${tab.url}...`;
  chrome.runtime.sendMessage(
    {
      type: 'SITEPILOT_API',
      apiBase,
      method: 'POST',
      path: '/api/sites/index',
      body: { url: tab.url, maxPages: 15 },
    },
    (resp) => {
      if (resp && resp.ok) {
        $log.textContent = `[INDEXED] ${resp.data.pagesIndexed} pages mapped for ${resp.data.siteId}`;
      } else {
        $log.textContent = `[ERR] ${resp?.data?.error || resp?.error || 'Crawl failed'}`;
      }
    }
  );
});

document.getElementById('consoleBtn').addEventListener('click', () => {
  const apiBase = $apiBase.value.trim().replace(/\/$/, '');
  chrome.tabs.create({ url: `${apiBase}/console` });
});

loadSettings();
