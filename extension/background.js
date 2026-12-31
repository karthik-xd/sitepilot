const DEFAULT_API_BASE = 'http://127.0.0.1:3456';
const ACTIVE_TABS_KEY = 'sitepilot_active_tabs';

async function getApiBase() {
  const res = await chrome.storage.local.get(['apiBase']);
  return (res.apiBase || DEFAULT_API_BASE).replace(/\/$/, '');
}

async function getActiveTabs() {
  try {
    const res = await chrome.storage.session.get([ACTIVE_TABS_KEY]);
    return new Set(res[ACTIVE_TABS_KEY] || []);
  } catch {
    return new Set();
  }
}

async function addActiveTab(tabId) {
  if (!tabId) return;
  const set = await getActiveTabs();
  set.add(tabId);
  await chrome.storage.session.set({ [ACTIVE_TABS_KEY]: Array.from(set) });
}

async function removeActiveTab(tabId) {
  if (!tabId) return;
  const set = await getActiveTabs();
  if (set.delete(tabId)) {
    await chrome.storage.session.set({ [ACTIVE_TABS_KEY]: Array.from(set) });
  }
}

function isInjectableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

// Follow user across page navigations inside active SitePilot tabs
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !isInjectableUrl(tab?.url)) return;
  const active = await getActiveTabs();
  if (!active.has(tabId)) return;

  chrome.scripting
    .executeScript({ target: { tabId }, files: ['content.js'] })
    .catch(() => {});
});

// Follow user when an active SitePilot tab opens a child tab (e.g., target="_blank")
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab?.id || !tab.openerTabId) return;
  const active = await getActiveTabs();
  if (active.has(tab.openerTabId)) {
    await addActiveTab(tab.id);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  removeActiveTab(tabId);
});

/**
 * Proxy API calls and execute browser-level tab actions (open tab, list/switch/close tabs)
 * from the translucent HUD injected into any website.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'SITEPILOT_REGISTER_TAB') {
    const tabId = msg.tabId || sender.tab?.id;
    addActiveTab(tabId).then(() => sendResponse({ ok: true, tabId }));
    return true;
  }

  if (msg.type === 'SITEPILOT_UNREGISTER_TAB') {
    const tabId = msg.tabId || sender.tab?.id;
    removeActiveTab(tabId).then(() => sendResponse({ ok: true, tabId }));
    return true;
  }

  if (msg.type === 'SITEPILOT_API') {
    (async () => {
      try {
        const apiBase = msg.apiBase || (await getApiBase());
        const res = await fetch(`${apiBase}${msg.path}`, {
          method: msg.method || 'GET',
          headers: { 'Content-Type': 'application/json' },
          body: msg.body ? JSON.stringify(msg.body) : undefined,
        });
        const data = await res.json();
        sendResponse({ ok: res.ok, status: res.status, data });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'SITEPILOT_OPEN_TAB') {
    (async () => {
      try {
        const tab = await chrome.tabs.create({ url: msg.url, active: msg.active !== false });
        if (tab.id && msg.autoInject !== false) {
          await addActiveTab(tab.id);
        }
        sendResponse({ ok: true, tabId: tab.id, url: msg.url });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'SITEPILOT_LIST_TABS') {
    (async () => {
      try {
        const tabs = await chrome.tabs.query({ currentWindow: true });
        sendResponse({
          ok: true,
          tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active })),
        });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'SITEPILOT_SWITCH_TAB') {
    (async () => {
      try {
        await chrome.tabs.update(Number(msg.tabId), { active: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'SITEPILOT_CLOSE_TAB') {
    (async () => {
      try {
        if (sender.tab?.id) {
          await removeActiveTab(sender.tab.id);
          await chrome.tabs.remove(sender.tab.id);
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  return false;
});
