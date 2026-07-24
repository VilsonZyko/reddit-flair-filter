// Reddit Flair Filter — Background Service Worker

// ── Startup & Install Handlers ──────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    chrome.storage.local.set({
      enabled:             true,
      filterMode:          'remove',
      profiles:            [{ id: 'global', name: 'General', subreddits: [], blockedFlairs: [] }],
      activeProfileId:     'global',
      hiddenCount:         0,
      lifetimeHiddenCount: 0,
      closedTabsHiddenCount: 0,
      tabHiddenCounts:     {},
    });
  } else {
    // Migration check: update profile name 'Global' -> 'General'
    const stored = await chrome.storage.local.get(['profiles', 'activeProfileId']);
    if (Array.isArray(stored.profiles)) {
      let modified = false;
      const profiles = stored.profiles.map(p => {
        if (p.id === 'global' && p.name === 'Global') {
          modified = true;
          return { ...p, name: 'General' };
        }
        return p;
      });
      if (modified) await chrome.storage.local.set({ profiles });
    }
  }
});

// ── Browser Startup: Reset active profile to General & reset session counter ──
chrome.runtime.onStartup.addListener(async () => {
  // When Chrome is reopened, reset activeProfileId to 'global' (General)
  // and reset session hiddenCount to 0.
  const stored = await chrome.storage.local.get(['profiles']);
  if (Array.isArray(stored.profiles)) {
    let modified = false;
    const profiles = stored.profiles.map(p => {
      if (p.id === 'global' && p.name === 'Global') {
        modified = true;
        return { ...p, name: 'General' };
      }
      return p;
    });
    if (modified) await chrome.storage.local.set({ profiles });
  }

  await chrome.storage.local.set({
    activeProfileId:       'global',
    hiddenCount:           0,
    closedTabsHiddenCount: 0,
    tabHiddenCounts:       {},
  });
});

// ── Tab Close Handler: Reset session count when all Reddit tabs close ────────
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.local.get(['tabHiddenCounts', 'closedTabsHiddenCount'], (stored) => {
    const tabCounts = stored.tabHiddenCounts || {};
    const lastCount = tabCounts[tabId] || 0;

    delete tabCounts[tabId];
    const newClosed = (stored.closedTabsHiddenCount || 0) + lastCount;

    chrome.tabs.query({ url: ['*://www.reddit.com/*', '*://old.reddit.com/*'] }, (redditTabs) => {
      if (!redditTabs || redditTabs.length === 0) {
        // All Reddit tabs closed! Reset session counters and active profile back to General
        chrome.storage.local.set({
          activeProfileId:       'global',
          hiddenCount:           0,
          closedTabsHiddenCount: 0,
          tabHiddenCounts:       {},
        });
      } else {
        let activeSum = 0;
        for (const id in tabCounts) {
          activeSum += (tabCounts[id] || 0);
        }
        const totalSession = activeSum + newClosed;

        chrome.storage.local.set({
          tabHiddenCounts:       tabCounts,
          closedTabsHiddenCount: newClosed,
          hiddenCount:           totalSession,
        });
      }
    });
  });
});

// ── Message Listener (Badge updates & Counter Tracking) ────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'UPDATE_BADGE') {
    const count   = message.count   ?? 0;
    const enabled = message.enabled !== false; // default true if absent
    const tabId   = sender.tab?.id;
    if (tabId !== undefined) {
      if (!enabled) {
        chrome.action.setBadgeText({ text: 'OFF', tabId });
        chrome.action.setBadgeBackgroundColor({ color: '#555560', tabId });
      } else if (count > 0) {
        const text = count > 999 ? '999+' : String(count);
        chrome.action.setBadgeText({ text, tabId });
        chrome.action.setBadgeBackgroundColor({ color: '#ff4500', tabId });
      } else {
        chrome.action.setBadgeText({ text: '', tabId });
      }
    }
    return;
  }

  if (message.action === 'REPORT_TAB_HIDDEN_COUNT') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return;

    const count = message.count || 0;
    const lifetimeDelta = message.lifetimeDelta || 0;

    chrome.storage.local.get(['tabHiddenCounts', 'closedTabsHiddenCount', 'lifetimeHiddenCount'], (stored) => {
      const tabCounts = stored.tabHiddenCounts || {};
      tabCounts[tabId] = count;

      const newLifetime = (stored.lifetimeHiddenCount || 0) + lifetimeDelta;

      let activeSum = 0;
      for (const id in tabCounts) {
        activeSum += (tabCounts[id] || 0);
      }

      const closedCount = stored.closedTabsHiddenCount || 0;
      const totalSession = activeSum + closedCount;

      chrome.storage.local.set({
        tabHiddenCounts:     tabCounts,
        lifetimeHiddenCount: newLifetime,
        hiddenCount:         totalSession,
      });
    });
    return;
  }

  if (message.action === 'REPORT_TAB_NAVIGATED') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return;

    chrome.storage.local.get(['tabHiddenCounts', 'closedTabsHiddenCount'], (stored) => {
      const tabCounts = stored.tabHiddenCounts || {};
      const lastCount = tabCounts[tabId] || 0;

      delete tabCounts[tabId];
      const newClosed = (stored.closedTabsHiddenCount || 0) + lastCount;

      let activeSum = 0;
      for (const id in tabCounts) {
        activeSum += (tabCounts[id] || 0);
      }

      const totalSession = activeSum + newClosed;

      chrome.storage.local.set({
        tabHiddenCounts:       tabCounts,
        closedTabsHiddenCount: newClosed,
        hiddenCount:           totalSession,
      });
    });
    return;
  }
});

// ── Keyboard Shortcut: Alt+Shift+F toggles filter on/off ──────────────────
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-filter') return;

  const stored     = await chrome.storage.local.get(['enabled', 'filterMode', 'profiles']);
  const newEnabled = !stored.enabled;

  // If turning filter off, reset session count
  if (!newEnabled) {
    await chrome.storage.local.set({
      enabled:               newEnabled,
      hiddenCount:           0,
      closedTabsHiddenCount: 0,
      tabHiddenCounts:       {},
    });
  } else {
    await chrome.storage.local.set({ enabled: newEnabled });
  }

  // Notify all open Reddit tabs so they re-scan immediately
  const profiles   = stored.profiles   || [{ id: 'global', name: 'General', subreddits: [], blockedFlairs: [] }];
  const filterMode = stored.filterMode || 'remove';
  const tabs       = await chrome.tabs.query({ url: ['*://www.reddit.com/*', '*://old.reddit.com/*'] });

  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.tabs.sendMessage(tab.id, {
      action:     'SETTINGS_UPDATED',
      enabled:    newEnabled,
      filterMode: filterMode,
      profiles:   profiles,
    }).catch(() => {}); // Tab may not have a content script
  }
});
