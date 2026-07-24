/**
 * Reddit Flair Filter — Content Script (content.js)
 * Manifest V3 · Vanilla ES6+
 *
 * Supports:
 *  - Modern Reddit (www.reddit.com — shreddit web components)
 *  - Old Reddit   (old.reddit.com — classic div.thing layout)
 *
 * Features:
 *  - Profile-aware flair matching: subreddit profiles replace global list
 *  - Session hidden count (resets when filter toggled off)
 *  - Lifetime hidden count (only goes up, persisted forever)
 *  - GET_PAGE_FLAIRS: merges DOM scan + Reddit link_flair_v2 API
 *  - MutationObserver for infinite-scroll, debounced at 120 ms
 *  - SPA-navigation aware (soft-nav events + popstate)
 */

'use strict';

// ── Constants ──────────────────────────────────────────────────────────────

const SHREDDIT_FLAIR_ATTRS = ['flair-text', 'post-flair-text', 'badge-label'];
const STUB_CLASS       = 'rff-stub';
const STUB_ATTR        = 'data-rff-flair';
const PROCESSED_ATTR   = 'data-rff-processed';
const ORIGINAL_DISPLAY = 'data-rff-original-display';
const DEBOUNCE_MS      = 120;

// ── Per-page counters ──────────────────────────────────────────────────────

/** Posts currently hidden — drives the Session count. Cleared on nav / toggle-off. */
const _filteredPostKeys = new Set();

/**
 * Post keys already counted toward the lifetime total in this page load.
 * Prevents double-counting when Reddit's virtual list recycles elements.
 */
const _lifetimeCountedThisSession = new Set();

/** In-memory lifetime total; loaded from storage on boot, incremented locally. */
let _lifetimeHiddenCount = 0;

// ── Layout Detection ───────────────────────────────────────────────────────

function isOldReddit() {
  return location.hostname === 'old.reddit.com';
}

/**
 * Extract the current subreddit from the URL path (lowercase), or null.
 * Works on both modern and old Reddit.
 */
function getCurrentSubreddit() {
  const match = location.pathname.match(/^\/r\/([^/]+)/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Compute the effective blocked-flair list for the current subreddit.
 *
 * Rules:
 *  - If one or more non-global profiles list the current subreddit →
 *    use ONLY those profiles' flairs (they replace the global list entirely).
 *  - Otherwise → fall back to the global profile's flairs.
 *
 * @param {object[]} profiles
 * @param {string|null} subreddit — lowercase subreddit name
 * @returns {string[]}
 */
function getEffectiveBlockedFlairs(profiles, subreddit) {
  if (!Array.isArray(profiles) || profiles.length === 0) return [];

  if (subreddit) {
    const subProfiles = profiles.filter(p =>
      p.id !== 'global' &&
      Array.isArray(p.subreddits) &&
      p.subreddits.some(s => s.toLowerCase() === subreddit)
    );
    if (subProfiles.length > 0) {
      // Subreddit-specific profiles completely replace the global list
      return subProfiles.flatMap(p => p.blockedFlairs || []);
    }
  }

  const global = profiles.find(p => p.id === 'global');
  return global?.blockedFlairs || [];
}

/**
 * Home-feed subreddits that should always fall back to the Global profile.
 * "all", "popular", and "friends" are Reddit meta-feeds, not real communities.
 */
const HOME_SUBS = new Set(['all', 'popular', 'friends']);

/**
 * Return the profile ID that should be active for the given subreddit.
 * Used to keep the popup in sync when navigating between subreddits.
 *
 * @param {object[]} profiles
 * @param {string|null} subreddit — lowercase
 * @returns {string} profileId
 */
function getMatchingProfileId(profiles, subreddit) {
  if (!subreddit || HOME_SUBS.has(subreddit)) return 'global';
  const match = profiles.find(p =>
    p.id !== 'global' &&
    Array.isArray(p.subreddits) &&
    p.subreddits.some(s => s.toLowerCase() === subreddit)
  );
  return match ? match.id : 'global';
}

// ── Post Key ───────────────────────────────────────────────────────────────

function getPostKey(postEl) {
  if (isOldReddit()) {
    return postEl.getAttribute('data-fullname') || postEl.id || null;
  }
  return (
    postEl.getAttribute('permalink') ||
    postEl.getAttribute('post-id')   ||
    postEl.getAttribute('id')        ||
    postEl.getAttribute('fullname')  ||
    null
  );
}

// ── Flair Extraction ───────────────────────────────────────────────────────

function extractFlairs(postEl) {
  const flairs = new Set();

  if (isOldReddit()) {
    postEl.querySelectorAll('.linkflairlabel, .flair').forEach(el => {
      const text = el.textContent.trim();
      if (text) flairs.add(text);
    });
  } else {
    // 1. Direct attributes on <shreddit-post>
    SHREDDIT_FLAIR_ATTRS.forEach(attr => {
      const val = postEl.getAttribute(attr);
      if (val && val.trim()) flairs.add(val.trim());
    });

    // 2. <shreddit-post-flair> web component — shadow DOM + light DOM
    postEl.querySelectorAll('shreddit-post-flair, [slot="flair"]').forEach(el => {
      const root = el.shadowRoot;
      if (root) {
        root.querySelectorAll('[class*="flair"], span, div').forEach(inner => {
          const t = inner.textContent.trim();
          if (t && t.length < 120) flairs.add(t);
        });
      }
      const text = el.textContent.trim();
      if (text && text.length < 120) flairs.add(text);
      ['flair-text', 'text', 'label'].forEach(a => {
        const v = el.getAttribute(a);
        if (v && v.trim()) flairs.add(v.trim());
      });
    });

    // 3. Generic flair containers
    postEl.querySelectorAll('[data-flair-text], flair-tag, [class*="flair-text"]').forEach(el => {
      const text = el.getAttribute('data-flair-text') || el.textContent.trim();
      if (text && text.length < 120) flairs.add(text);
    });

    // 4. Anchor tags with flair search params
    postEl.querySelectorAll('a[href*="flair_name="], a[href*="flair_text="]').forEach(a => {
      try {
        const url   = new URL(a.href);
        const flair = url.searchParams.get('flair_name') || url.searchParams.get('flair_text');
        if (flair) flairs.add(decodeURIComponent(flair));
      } catch {/* malformed href */}
    });

    // 5. Inline flair spans / badges
    postEl.querySelectorAll(
      '[class*="flair"]:not(script):not(style), ' +
      '[data-click-id="flair"], ' +
      '[class*="PostFlair"], ' +
      '[class*="post-flair"]'
    ).forEach(el => {
      const text = el.textContent.trim();
      if (text && text.length < 120) flairs.add(text);
    });
  }

  return [...flairs];
}

// ── Matching ───────────────────────────────────────────────────────────────

function matchesFlair(postFlairs, blockedFlairs) {
  for (const postFlair of postFlairs) {
    const pf = postFlair.toLowerCase();
    for (const blocked of blockedFlairs) {
      if (pf.includes(blocked.toLowerCase())) {
        return { matched: true, matchedFlair: postFlair };
      }
    }
  }
  return { matched: false, matchedFlair: '' };
}

// ── Collapse Stub ──────────────────────────────────────────────────────────

function createStub(postEl, flairName) {
  const existing = postEl.nextElementSibling;
  if (existing && existing.classList.contains(STUB_CLASS)) {
    existing.setAttribute(STUB_ATTR, flairName);
    return existing;
  }

  const stub = document.createElement('div');
  stub.className = STUB_CLASS;
  stub.setAttribute(STUB_ATTR, flairName);
  stub.style.cssText = `
    display:flex;align-items:center;gap:10px;padding:7px 14px;
    margin:4px 0;background:rgba(255,69,0,0.07);
    border:1px solid rgba(255,69,0,0.2);border-radius:8px;
    font-size:12px;color:rgba(255,255,255,0.45);cursor:pointer;
    transition:background 0.15s,border-color 0.15s;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
    user-select:none;
  `;
  stub.innerHTML = `
    <span style="color:#ff4500;font-size:14px;line-height:1">⊘</span>
    <span>Post hidden <span style="opacity:.6">(Flair: <em style="font-style:normal;color:rgba(255,120,60,.8)">${escapeHtml(flairName)}</em>)</span></span>
    <span style="margin-left:auto;font-size:11px;opacity:.5">Click to reveal</span>
  `;

  stub.addEventListener('mouseenter', () => {
    stub.style.background  = 'rgba(255,69,0,0.13)';
    stub.style.borderColor = 'rgba(255,69,0,0.4)';
  });
  stub.addEventListener('mouseleave', () => {
    stub.style.background  = 'rgba(255,69,0,0.07)';
    stub.style.borderColor = 'rgba(255,69,0,0.2)';
  });
  stub.addEventListener('click', () => revealPost(postEl, stub));

  postEl.parentNode?.insertBefore(stub, postEl.nextSibling);
  return stub;
}

function revealPost(postEl, stub) {
  const orig = postEl.getAttribute(ORIGINAL_DISPLAY);
  postEl.style.display = orig || '';
  postEl.removeAttribute(ORIGINAL_DISPLAY);
  postEl.removeAttribute(PROCESSED_ATTR);
  stub.remove();
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Apply / Remove Filter ──────────────────────────────────────────────────

function processPost(postEl, settings) {
  const { enabled, blockedFlairs, filterMode } = settings;

  if (!enabled || blockedFlairs.length === 0) {
    restorePost(postEl);
    const key = getPostKey(postEl);
    if (key) _filteredPostKeys.delete(key);
    return 0;
  }

  const flairs = extractFlairs(postEl);
  const { matched, matchedFlair } = matchesFlair(flairs, blockedFlairs);

  let lifetimeDelta = 0;
  if (matched) {
    const key = getPostKey(postEl);
    if (key) {
      _filteredPostKeys.add(key);
      if (!_lifetimeCountedThisSession.has(key)) {
        _lifetimeCountedThisSession.add(key);
        lifetimeDelta = 1;
      }
    }

    const alreadyHidden = postEl.getAttribute(PROCESSED_ATTR) === filterMode;
    if (alreadyHidden) return lifetimeDelta;

    restorePost(postEl);
    postEl.setAttribute(PROCESSED_ATTR, filterMode);

    const orig = postEl.style.display || '';
    postEl.setAttribute(ORIGINAL_DISPLAY, orig);
    postEl.style.display = 'none';

    if (filterMode === 'collapse') {
      createStub(postEl, matchedFlair);
    }
  } else {
    if (postEl.hasAttribute(PROCESSED_ATTR)) restorePost(postEl);
    const key = getPostKey(postEl);
    if (key) _filteredPostKeys.delete(key);
  }

  return lifetimeDelta;
}

function restorePost(postEl) {
  if (!postEl.hasAttribute(PROCESSED_ATTR)) return;
  const orig = postEl.getAttribute(ORIGINAL_DISPLAY);
  postEl.style.display = orig || '';
  postEl.removeAttribute(ORIGINAL_DISPLAY);
  postEl.removeAttribute(PROCESSED_ATTR);
  const next = postEl.nextElementSibling;
  if (next && next.classList.contains(STUB_CLASS)) next.remove();
}

// ── Scan All Posts ─────────────────────────────────────────────────────────

function postSelector() {
  return isOldReddit()
    ? 'div.thing.link, div.thing[data-type="link"]'
    : 'shreddit-post';
}

function scanPosts(settings, elements) {
  const posts = elements
    ? elements
    : [...document.querySelectorAll(postSelector())];
  let lifetimeDelta = 0;
  posts.forEach(el => {
    lifetimeDelta += processPost(el, settings);
  });
  persistCounts(lifetimeDelta);
}

/**
 * Sync tab count & badge to background.
 */
function persistCounts(lifetimeDelta = 0) {
  if (!isContextAlive()) return;
  try {
    const sessionCount = _filteredPostKeys.size;
    const enabled      = _currentSettings?.enabled !== false;

    chrome.runtime.sendMessage({
      action:        'REPORT_TAB_HIDDEN_COUNT',
      count:         sessionCount,
      lifetimeDelta: lifetimeDelta,
    }).catch(() => {});

    chrome.runtime.sendMessage({
      action:  'UPDATE_BADGE',
      count:   sessionCount,
      enabled,
    }).catch(() => {});
  } catch {
    // Extension context invalidated — ignore.
  }
}

// ── MutationObserver ───────────────────────────────────────────────────────

let _currentSettings  = null;
let _debounceTimer    = null;
let _observer         = null;
const _pendingNewPosts = new Set();

function handleMutations(mutations) {
  if (!_currentSettings) return;
  const selector = postSelector();

  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (node.matches?.(selector)) _pendingNewPosts.add(node);
      node.querySelectorAll?.(selector).forEach(p => _pendingNewPosts.add(p));
    }
  }

  if (_pendingNewPosts.size === 0) return;

  clearTimeout(_debounceTimer);
  _debounceTimer = setTimeout(() => {
    if (!_currentSettings || _pendingNewPosts.size === 0) return;
    let lifetimeDelta = 0;
    _pendingNewPosts.forEach(p => {
      lifetimeDelta += processPost(p, _currentSettings);
    });
    _pendingNewPosts.clear();
    persistCounts(lifetimeDelta);
  }, DEBOUNCE_MS);
}

function startObserver() {
  if (_observer) { _observer.disconnect(); _observer = null; }
  _observer = new MutationObserver(handleMutations);
  const target = isOldReddit()
    ? (document.getElementById('siteTable') || document.body)
    : document.body;
  _observer.observe(target, { childList: true, subtree: true });
}

// ── Settings Loading ───────────────────────────────────────────────────────

async function loadSettings() {
  const stored = await chrome.storage.local.get([
    'enabled', 'filterMode', 'profiles', 'blockedFlairs', 'lifetimeHiddenCount',
  ]);

  // Bootstrap lifetime counter from storage
  _lifetimeHiddenCount = stored.lifetimeHiddenCount || 0;

  // Migration: if profiles key doesn't exist, build it from old flat blockedFlairs
  let profiles = stored.profiles;
  if (!profiles) {
    profiles = [{
      id:            'global',
      name:          'General',
      subreddits:    [],
      blockedFlairs: stored.blockedFlairs || [],
    }];
    chrome.storage.local.set({ profiles });
  } else {
    // Migration: update 'Global' -> 'General'
    profiles = profiles.map(p => p.id === 'global' && p.name === 'Global' ? { ...p, name: 'General' } : p);
  }

  const subreddit = getCurrentSubreddit();

  return {
    enabled:       stored.enabled    !== undefined ? stored.enabled    : true,
    filterMode:    stored.filterMode || 'remove',
    profiles,
    blockedFlairs: getEffectiveBlockedFlairs(profiles, subreddit),
  };
}

// ── Subreddit Flair Extractor (Multi-Source & Cached) ─────────────────────

/** In-memory cache of extracted flairs per subreddit */
const _subredditFlairCache = new Map();

/**
 * Ultra-Lean Subreddit Flair Extractor:
 * 1. Tries Reddit's official link_flair_v2.json endpoint (tiny ~2 KB template list).
 * 2. If link_flair_v2 is empty/forbidden, falls back to a single light /hot.json?limit=25 (~15 KB).
 */
async function fetchSubredditFlairs(subreddit) {
  const flairs = new Set();
  if (!subreddit) return flairs;

  const sub = subreddit.toLowerCase();

  const addText = (text) => {
    if (text && typeof text === 'string') {
      const trimmed = text.trim();
      if (trimmed && trimmed.length < 120) flairs.add(trimmed);
    }
  };

  try {
    // Primary: Official flair template API (2 KB, fast)
    const resp = await fetch(`/r/${sub}/api/link_flair_v2.json`, {
      headers: { 'Accept': 'application/json' },
      credentials: 'include',
    });

    if (resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data) && data.length > 0) {
        data.forEach(item => {
          addText(item.text || item.label);
          if (Array.isArray(item.richtext)) {
            item.richtext.forEach(rt => addText(rt.t));
          }
        });
        return flairs; // Fast exit if primary succeeded!
      }
    }
  } catch {}

  // Fallback: Single light fetch of top 25 hot posts (~15 KB)
  try {
    const resp = await fetch(`/r/${sub}/hot.json?limit=25`, {
      headers: { 'Accept': 'application/json' },
      credentials: 'include',
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.data?.children && Array.isArray(data.data.children)) {
        data.data.children.forEach(child => {
          const pData = child.data;
          if (!pData) return;
          addText(pData.link_flair_text);
          if (Array.isArray(pData.link_flair_richtext)) {
            pData.link_flair_richtext.forEach(rt => addText(rt.t));
          }
        });
      }
    }
  } catch {}

  return flairs;
}

// ── Message Listener ───────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {

  if (message.action === 'SETTINGS_UPDATED') {
    const subreddit  = getCurrentSubreddit();
    const profiles   = message.profiles || _currentSettings?.profiles || [];
    _currentSettings = {
      enabled:       message.enabled,
      filterMode:    message.filterMode,
      profiles,
      blockedFlairs: getEffectiveBlockedFlairs(profiles, subreddit),
    };
    scanPosts(_currentSettings);
    sendResponse({ ok: true });
  }

  if (message.action === 'GET_HIDDEN_COUNT') {
    sendResponse({
      count:        document.querySelectorAll(`[${PROCESSED_ATTR}]`).length,
      sessionCount: _filteredPostKeys.size,
    });
  }

  if (message.action === 'GET_PAGE_FLAIRS') {
    // Multi-source flair extraction: DOM + embedded JSON + v2/v1 API + Hot/New 100 posts
    (async () => {
      const subreddit = getCurrentSubreddit();
      const flairSet  = new Set();

      // 1. In-memory cache for this subreddit
      if (subreddit && _subredditFlairCache.has(subreddit)) {
        _subredditFlairCache.get(subreddit).forEach(f => flairSet.add(f));
      }

      // 2. DOM elements scan (visible posts)
      document.querySelectorAll(postSelector()).forEach(postEl => {
        extractFlairs(postEl).forEach(f => flairSet.add(f));
      });

      // 3. Embedded page script tags
      document.querySelectorAll('script[type="application/json"], script[id*="data"], script[id*="state"]').forEach(script => {
        try {
          const text = script.textContent;
          if (!text || text.length > 500000) return;
          const matches = text.match(/"linkFlairText"\s*:\s*"([^"]+)"|"flairText"\s*:\s*"([^"]+)"|"link_flair_text"\s*:\s*"([^"]+)"/g);
          if (matches) {
            matches.forEach(m => {
              const val = m.split(':')[1]?.replace(/["\s]/g, '').replace(String.fromCharCode(125), '').trim();
              if (val && val.length < 120) flairSet.add(val);
            });
          }
        } catch {}
      });

      // 4. Fetch comprehensive API flairs (v2, v1, hot 100, new 100)
      if (subreddit) {
        try {
          const apiFlairs = await fetchSubredditFlairs(subreddit);
          apiFlairs.forEach(f => flairSet.add(f));
        } catch {}

        // Cache merged result for fast retrieval
        _subredditFlairCache.set(subreddit, flairSet);
      }

      sendResponse({
        flairs:    [...flairSet].sort((a, b) => a.localeCompare(b)),
        subreddit: subreddit || null,
      });
    })();
    return true; // keep channel open for async sendResponse
  }

  return true;
});

// ── Storage Change Listener (keyboard shortcut fallback) ───────────────────

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  const updated = {};
  if (changes.enabled)    updated.enabled    = changes.enabled.newValue;
  if (changes.filterMode) updated.filterMode = changes.filterMode.newValue;
  if (changes.profiles)   updated.profiles   = changes.profiles.newValue;

  if (Object.keys(updated).length === 0) return;

  _currentSettings = { ..._currentSettings, ...updated };
  // Recompute effective flairs whenever profiles or toggle state change
  const subreddit = getCurrentSubreddit();
  _currentSettings.blockedFlairs = getEffectiveBlockedFlairs(
    _currentSettings.profiles || [],
    subreddit
  );
  scanPosts(_currentSettings);
});

// ── Context Guard ─────────────────────────────────────────────────────────

/**
 * Returns false when the extension has been reloaded/updated and this
 * content script's context is no longer valid. All chrome.* API calls
 * will throw if called after invalidation, so we check first.
 */
function isContextAlive() {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

// ── Navigation Handler ─────────────────────────────────────────────────────

/**
 * Called on every URL change (SPA navigation, back/forward, pushState).
 * 1. Recomputes the effective flair list for the new subreddit.
 * 2. Writes activeProfileId to storage so the popup auto-switches.
 * 3. Re-scans the DOM and restarts the MutationObserver.
 *
 * @param {boolean} [resetSession] — clear session counts (true for clean navs)
 */
function handleNavigation(resetSession = true) {
  // Extension was reloaded — stop doing anything chrome-API related.
  if (!isContextAlive() || !_currentSettings) return;

  if (resetSession) {
    try {
      chrome.runtime.sendMessage({ action: 'REPORT_TAB_NAVIGATED' }).catch(() => {});
    } catch {}

    _filteredPostKeys.clear();
    document.querySelectorAll(`.${STUB_CLASS}`).forEach(s => s.remove());
  }

  const subreddit = getCurrentSubreddit();
  const profiles  = _currentSettings.profiles || [];

  // Recompute which flairs to block
  _currentSettings.blockedFlairs = getEffectiveBlockedFlairs(profiles, subreddit);

  // Tell the popup which profile is now active (it listens via storage.onChanged)
  try {
    const profileId = getMatchingProfileId(profiles, subreddit);
    chrome.storage.local.set({ activeProfileId: profileId });
  } catch {
    // Context invalidated between the check and the call — safe to ignore.
    return;
  }

  scanPosts(_currentSettings);
  startObserver();
}

// ── Boot ───────────────────────────────────────────────────────────────────

async function main() {
  _currentSettings = await loadSettings();

  const delay = document.readyState === 'complete' ? 0 : 600;
  setTimeout(() => {
    scanPosts(_currentSettings);
    startObserver();
  }, delay);

  // ── Intercept History API (most reliable SPA detection) ──────────────────
  // Reddit uses pushState for intra-app navigation. By wrapping it we catch
  // every URL change before any soft-nav events fire.
  let _lastHref = location.href;

  const _origPushState = history.pushState.bind(history);
  history.pushState = function (...args) {
    _origPushState(...args);
    if (location.href !== _lastHref) {
      _lastHref = location.href;
      setTimeout(() => handleNavigation(true), 400);
    }
  };

  // replaceState fires very frequently on Reddit (scroll position etc.)
  // — only act on it when the pathname actually changes.
  const _origReplaceState = history.replaceState.bind(history);
  history.replaceState = function (...args) {
    _origReplaceState(...args);
    if (location.href !== _lastHref) {
      _lastHref = location.href;
      setTimeout(() => handleNavigation(false), 400);
    }
  };

  // ── soft-nav events (Reddit's own lifecycle hooks — belt-and-suspenders) ──
  document.addEventListener('soft-nav:start', () => {
    _filteredPostKeys.clear();
    persistCounts();
    document.querySelectorAll(`.${STUB_CLASS}`).forEach(s => s.remove());
  });

  document.addEventListener('soft-nav:end', () => {
    setTimeout(() => handleNavigation(false), 400);
  });

  // ── popstate (browser Back/Forward button, old Reddit) ───────────────────
  window.addEventListener('popstate', () => {
    if (location.href !== _lastHref) {
      _lastHref = location.href;
      setTimeout(() => handleNavigation(true), 300);
    }
  });

  // ── URL polling fallback (catches edge cases all others miss) ─────────────
  // Runs every 1.5 s with negligible CPU cost.
  // Clears itself when the extension is reloaded (context invalidated).
  const _pollInterval = setInterval(() => {
    if (!isContextAlive()) {
      clearInterval(_pollInterval);
      return;
    }
    if (location.href !== _lastHref) {
      _lastHref = location.href;
      handleNavigation(true);
    }
  }, 1500);
}

main();
