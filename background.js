// Reddit Flair Filter — Background Service Worker

// ── First Install: set default storage values ──────────────────────────────
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    chrome.storage.local.set({
      enabled:             true,
      filterMode:          'remove',
      profiles:            [{ id: 'global', name: 'Global', subreddits: [], blockedFlairs: [] }],
      activeProfileId:     'global',
      hiddenCount:         0,
      lifetimeHiddenCount: 0,
    });
  }
});

// ── Badge: update the extension icon for the sending tab ───────────────────
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message.action !== 'UPDATE_BADGE') return;

  const count   = message.count   ?? 0;
  const enabled = message.enabled !== false; // default true if absent
  const tabId   = sender.tab?.id;
  if (tabId === undefined) return;

  if (!enabled) {
    // Filter disabled — show a greyed-out "OFF" indicator
    chrome.action.setBadgeText({ text: 'OFF', tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#555560', tabId });
  } else if (count > 0) {
    // Active and filtering — Reddit orange
    const text = count > 999 ? '999+' : String(count);
    chrome.action.setBadgeText({ text, tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#ff4500', tabId });
  } else {
    // Active but nothing filtered — hide badge
    chrome.action.setBadgeText({ text: '', tabId });
  }
});

// ── Keyboard Shortcut: Alt+Shift+F toggles filter on/off ──────────────────
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-filter') return;

  const stored     = await chrome.storage.local.get(['enabled', 'filterMode', 'profiles']);
  const newEnabled = !stored.enabled;
  await chrome.storage.local.set({ enabled: newEnabled });

  // Notify all open Reddit tabs so they re-scan immediately
  const profiles   = stored.profiles   || [{ id: 'global', name: 'Global', subreddits: [], blockedFlairs: [] }];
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
