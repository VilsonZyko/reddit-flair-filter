/**
 * Reddit Flair Filter — Content Script (content.js)
 * Manifest V3 · Vanilla ES6+
 *
 * Supports:
 *  - Modern Reddit (www.reddit.com — shreddit web components)
 *  - Old Reddit   (old.reddit.com — classic div.thing layout)
 *
 * Features:
 *  - Multi-tier flair extraction: DOM attributes, SSR JSON, & Batched Info API
 *  - MutationObserver with attribute watching for deferred flair hydration
 *  - Subreddit-scoped flair suggestion isolation (never mixes homepage flairs into subreddits)
 *  - Profile-aware flair matching: subreddit profiles replace global list
 *  - Session hidden count (resets when filter toggled off / tabs close)
 *  - Lifetime hidden count (only goes up, persisted forever)
 *  - GET_PAGE_FLAIRS: merges DOM scan + cached subreddit flairs + Reddit link_flair_v2 API
 *  - SPA-navigation aware (soft-nav events + pushState/popstate)
 */

'use strict';

// ── Constants ──────────────────────────────────────────────────────────────

const SHREDDIT_FLAIR_ATTRS = ['flair-text', 'post-flair-text', 'badge-label', 'data-flair-text'];
const STUB_CLASS       = 'rff-stub';
const STUB_ATTR        = 'data-rff-flair';
const PROCESSED_ATTR   = 'data-rff-processed';
const ORIGINAL_DISPLAY = 'data-rff-original-display';
const DEBOUNCE_MS      = 120;
const BATCH_DEBOUNCE_MS = 50;

// ── Layout Detection & Navigation Constants ────────────────────────────────

function isOldReddit() {
  return location.hostname === 'old.reddit.com';
}

/**
 * Home-feed subreddits that should always fall back to the Global profile.
 */
const HOME_SUBS = new Set(['all', 'popular', 'friends']);

/**
 * Extract the current subreddit from the URL path (lowercase), or null.
 * Works on both modern and old Reddit.
 */
function getCurrentSubreddit() {
  const match = location.pathname.match(/^\/r\/([^/]+)/i);
  return match ? match[1].toLowerCase() : null;
}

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

// ── Post Flair Cache & Batch Fetch Queue ───────────────────────────────────

/**
 * In-memory map of post keys (ID, fullname, permalink) to their flair data.
 * Structure: Map<string, { flairs: string[], subreddit: string | null }>
 */
const _postFlairCache = new Map();

/** In-memory map of emoji alias to image URL (e.g. ":DC1:" -> "https://...") */
const _emojiMap = new Map();

/** Post IDs pending batch info query */
const _pendingBatchPostIds = new Set();

/** Post IDs already requested or resolved to avoid duplicate fetches */
const _fetchedPostIds = new Set();

let _batchFetchTimer = null;

function normalizePermalink(link) {
  if (typeof link !== 'string') return '';
  try {
    const url = new URL(link, location.origin);
    return url.pathname.replace(/\/$/, '').toLowerCase();
  } catch {
    return link.replace(/\/$/, '').toLowerCase();
  }
}

/**
 * Stores extracted post flairs into the fast lookup cache under multiple key aliases.
 * Automatically attributes post flairs to their specific subreddit.
 */
function storePostFlairs(id, permalink, flairs, subreddit = null) {
  if (!Array.isArray(flairs) || flairs.length === 0) return;

  const validFlairs = flairs
    .filter(f => typeof f === 'string' && f.trim().length > 0)
    .map(f => f.trim());

  if (validFlairs.length === 0) return;

  let sub = subreddit;
  if (!sub && permalink) {
    const m = permalink.match(/\/r\/([^/]+)/i);
    if (m) sub = m[1];
  }
  if (!sub) {
    const curr = getCurrentSubreddit();
    if (curr && !HOME_SUBS.has(curr)) sub = curr;
  }
  const normalizedSub = sub ? sub.toLowerCase() : null;

  const mergeEntry = (existing) => {
    const existingFlairs = existing?.flairs || [];
    const merged = [...new Set([...existingFlairs, ...validFlairs])];
    return {
      flairs: merged,
      subreddit: normalizedSub || existing?.subreddit || null,
    };
  };

  if (id && typeof id === 'string') {
    const rawId = id.trim();
    const cleanId = rawId.replace(/^t3_/, '');
    const fullId = `t3_${cleanId}`;

    const updated = mergeEntry(_postFlairCache.get(fullId));
    _postFlairCache.set(rawId, updated);
    _postFlairCache.set(cleanId, updated);
    _postFlairCache.set(fullId, updated);
  }

  if (permalink && typeof permalink === 'string') {
    const norm = normalizePermalink(permalink);
    if (norm) {
      const updated = mergeEntry(_postFlairCache.get(norm));
      _postFlairCache.set(norm, updated);
      _postFlairCache.set(permalink, updated);
    }
  }

  // If associated with a subreddit, also register into the subreddit flair cache
  if (normalizedSub) {
    const subFlairs = _subredditFlairCache.get(normalizedSub) || new Set();
    validFlairs.forEach(f => subFlairs.add(f));
    _subredditFlairCache.set(normalizedSub, subFlairs);
  }
}

/**
 * Ingests a batch of post data objects from the API batch resolver.
 */
function ingestPostDataBatch(posts) {
  if (!Array.isArray(posts) || posts.length === 0) return;

  posts.forEach(post => {
    if (post && (post.id || post.permalink) && Array.isArray(post.flairs)) {
      storePostFlairs(post.id, post.permalink, post.flairs, post.subreddit || null);
    }
  });

  if (_currentSettings) {
    scanPosts(_currentSettings);
  }
}

// ── Batch Info API Resolver ────────────────────────────────────────────────

function queuePostIdForFlairFetch(postId) {
  if (!postId || typeof postId !== 'string') return;
  const cleanId = postId.trim().replace(/^t3_/, '');
  const fullId = `t3_${cleanId}`;

  if (_fetchedPostIds.has(fullId) || _pendingBatchPostIds.has(fullId)) return;
  _pendingBatchPostIds.add(fullId);

  if (_batchFetchTimer !== null) clearTimeout(_batchFetchTimer);
  _batchFetchTimer = setTimeout(flushBatchFlairFetch, BATCH_DEBOUNCE_MS);
}

async function flushBatchFlairFetch() {
  if (_pendingBatchPostIds.size === 0) return;

  const idsToFetch = [..._pendingBatchPostIds].slice(0, 100);
  idsToFetch.forEach(id => {
    _pendingBatchPostIds.delete(id);
    _fetchedPostIds.add(id);
  });

  try {
    const url = `/api/info.json?id=${idsToFetch.join(',')}`;
    const resp = await fetch(url, {
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });

    if (!resp.ok) return;
    const data = await resp.json();
    const children = data?.data?.children;

    if (Array.isArray(children)) {
      const extractedPosts = [];
      children.forEach(child => {
        const pData = child?.data;
        if (!pData) return;

        let fullText = pData.link_flair_text;
        if (!fullText && Array.isArray(pData.link_flair_richtext)) {
          fullText = pData.link_flair_richtext.map(rt => rt.a || rt.t || '').join('');
        }
        const flairs = new Set();
        if (fullText) flairs.add(fullText.trim());

        if (Array.isArray(pData.link_flair_richtext)) {
          pData.link_flair_richtext.forEach(rt => {
            if (rt.e === 'emoji' && rt.a && rt.u) {
              _emojiMap.set(rt.a, rt.u);
            }
          });
        }
        extractedPosts.push({
          id: pData.name || pData.id,
          permalink: pData.permalink,
          subreddit: pData.subreddit ? pData.subreddit.toLowerCase() : null,
          flairs: [...flairs],
        });
      });

      ingestPostDataBatch(extractedPosts);
    }
  } catch {}

  if (_pendingBatchPostIds.size > 0) {
    if (_batchFetchTimer !== null) clearTimeout(_batchFetchTimer);
    _batchFetchTimer = setTimeout(flushBatchFlairFetch, 20);
  }
}

// ── Embedded SSR Script Parser ─────────────────────────────────────────────

function extractEmbeddedScriptFlairs() {
  document.querySelectorAll('script[type="application/json"], script[id*="data"], script[id*="state"]').forEach(script => {
    try {
      const text = script.textContent;
      if (!text || text.length > 3000000) return;

      const postMatches = text.matchAll(/"(t3_[a-z0-9]+)":\s*\{[^}]*?"(linkFlairText|link_flair_text|flairText)"\s*:\s*"([^"]+)"/gi);
      for (const match of postMatches) {
        const id = match[1];
        const flair = match[3];
        if (id && flair) {
          storePostFlairs(id, null, [flair]);
        }
      }
    } catch {}
  });
}

// ── Profile and Settings Management ────────────────────────────────────────

/**
 * Compute the effective blocked-flair list for the current subreddit.
 */
function getEffectiveBlockedFlairs(profiles, subreddit) {
  if (!Array.isArray(profiles) || profiles.length === 0) return [];

  if (subreddit && !HOME_SUBS.has(subreddit)) {
    const subProfiles = profiles.filter(p =>
      p.id !== 'global' &&
      Array.isArray(p.subreddits) &&
      p.subreddits.some(s => s.toLowerCase() === subreddit)
    );
    if (subProfiles.length > 0) {
      return subProfiles.flatMap(p => p.blockedFlairs || []);
    }
  }

  const global = profiles.find(p => p.id === 'global');
  return global?.blockedFlairs || [];
}

function getMatchingProfileId(profiles, subreddit) {
  if (!subreddit || HOME_SUBS.has(subreddit)) return 'global';
  const match = profiles.find(p =>
    p.id !== 'global' &&
    Array.isArray(p.subreddits) &&
    p.subreddits.some(s => s.toLowerCase() === subreddit)
  );
  return match ? match.id : 'global';
}

// ── Post Key & ID Extraction ───────────────────────────────────────────────

function getPostId(postEl) {
  if (isOldReddit()) {
    return postEl.getAttribute('data-fullname') || postEl.id || null;
  }

  const attrId =
    postEl.getAttribute('post-id') ||
    postEl.getAttribute('id') ||
    postEl.getAttribute('fullname') ||
    postEl.getAttribute('name');

  if (attrId) {
    const match = attrId.match(/t3_[a-z0-9]+/i);
    if (match) return match[0].toLowerCase();
    return attrId.toLowerCase();
  }

  const permalink = postEl.getAttribute('permalink');
  if (permalink) {
    const match = permalink.match(/comments\/([a-z0-9]+)/i);
    if (match) return `t3_${match[1].toLowerCase()}`;
  }

  return null;
}

function getPostKey(postEl) {
  if (isOldReddit()) {
    return postEl.getAttribute('data-fullname') || postEl.id || null;
  }
  const id = getPostId(postEl);
  if (id) return id;
  const permalink = postEl.getAttribute('permalink');
  if (permalink) return normalizePermalink(permalink);
  return (
    postEl.getAttribute('post-id')   ||
    postEl.getAttribute('id')        ||
    postEl.getAttribute('fullname')  ||
    null
  );
}

// ── Flair Extraction (Multi-Tier) ──────────────────────────────────────────

function extractFlairs(postEl) {
  const flairs = new Set();

  // Tier 1: DOM Elements & Attributes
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
      } catch {}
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

  // Tier 2: Check Post Flair Cache (from SSR parser or Batch API)
  const postId = getPostId(postEl);
  if (postId) {
    const cachedById = _postFlairCache.get(postId) || _postFlairCache.get(postId.replace(/^t3_/, ''));
    if (cachedById?.flairs) {
      cachedById.flairs.forEach(f => flairs.add(f));
    }
  }

  const permalink = postEl.getAttribute('permalink');
  if (permalink) {
    const norm = normalizePermalink(permalink);
    const cachedByLink = _postFlairCache.get(norm) || _postFlairCache.get(permalink);
    if (cachedByLink?.flairs) {
      cachedByLink.flairs.forEach(f => flairs.add(f));
    }
  }

  // Tier 3: If no flair found and not on Old Reddit, trigger batch API query
  if (flairs.size === 0 && !isOldReddit() && postId) {
    queuePostIdForFlairFetch(postId);
  }

  return [...flairs];
}

// ── Matching ───────────────────────────────────────────────────────────────

function normalizeFlairText(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchesFlair(postFlairs, blockedFlairs) {
  for (const postFlair of postFlairs) {
    const pf = normalizeFlairText(postFlair);
    if (!pf) continue;
    for (const blocked of blockedFlairs) {
      const bf = normalizeFlairText(blocked);
      if (bf && pf === bf) {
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

function scanPosts(settings, elements = null) {
  if (!settings) return;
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
  } catch {}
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
    if (mutation.type === 'childList') {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const elem = /** @type {Element} */ (node);
        if (elem.matches?.(selector)) _pendingNewPosts.add(elem);
        elem.querySelectorAll?.(selector).forEach(p => _pendingNewPosts.add(p));
        const closest = elem.closest?.(selector);
        if (closest) _pendingNewPosts.add(closest);
      }
    } else if (mutation.type === 'attributes') {
      const target = mutation.target;
      if (target.nodeType === Node.ELEMENT_NODE) {
        const elem = /** @type {Element} */ (target);
        if (elem.matches?.(selector)) _pendingNewPosts.add(elem);
        const closest = elem.closest?.(selector);
        if (closest) _pendingNewPosts.add(closest);
      }
    }
  }

  if (_pendingNewPosts.size === 0) return;

  if (_debounceTimer !== null) clearTimeout(_debounceTimer);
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
    : (document.body || document.documentElement);

  if (target) {
    _observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: SHREDDIT_FLAIR_ATTRS,
    });
  }
}

// ── Settings Loading ───────────────────────────────────────────────────────

async function loadSettings() {
  const stored = await chrome.storage.local.get([
    'enabled', 'filterMode', 'profiles', 'blockedFlairs', 'lifetimeHiddenCount',
  ]);

  _lifetimeHiddenCount = stored.lifetimeHiddenCount || 0;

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
    profiles = profiles.map(p => p.id === 'global' && p.name === 'Global' ? { ...p, name: 'General' } : p);
  }

  const subreddit = getCurrentSubreddit();

  return {
    enabled:       stored.enabled !== undefined ? stored.enabled : true,
    filterMode:    stored.filterMode || 'remove',
    profiles,
    blockedFlairs: getEffectiveBlockedFlairs(profiles, subreddit),
  };
}

// ── Subreddit Flair Extractor (Multi-Source & Cached) ─────────────────────

const _subredditFlairCache = new Map();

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
    const resp = await fetch(`/r/${sub}/api/link_flair_v2.json`, {
      headers: { 'Accept': 'application/json' },
      credentials: 'include',
    });

    if (resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data) && data.length > 0) {
        data.forEach(item => {
          let fullText = item.text || item.label;
          if (!fullText && Array.isArray(item.richtext)) {
            fullText = item.richtext.map(rt => rt.a || rt.t || '').join('');
          }
          addText(fullText);

          if (Array.isArray(item.richtext)) {
            item.richtext.forEach(rt => {
              if (rt.e === 'emoji' && rt.a && rt.u) {
                _emojiMap.set(rt.a, rt.u);
              }
            });
          }
        });
        return flairs;
      }
    }
  } catch {}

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
          
          let fullText = pData.link_flair_text;
          if (!fullText && Array.isArray(pData.link_flair_richtext)) {
            fullText = pData.link_flair_richtext.map(rt => rt.a || rt.t || '').join('');
          }
          addText(fullText);

          if (Array.isArray(pData.link_flair_richtext)) {
            pData.link_flair_richtext.forEach(rt => {
              if (rt.e === 'emoji' && rt.a && rt.u) {
                _emojiMap.set(rt.a, rt.u);
              }
            });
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
    (async () => {
      const subreddit = getCurrentSubreddit();
      const flairSet  = new Set();

      if (subreddit && !HOME_SUBS.has(subreddit)) {
        // ── SUBREDDIT VIEW (e.g. /r/technology) ───────────────────────────
        // Only return flairs belonging to THIS subreddit. Never leak wider homepage feeds.

        // 1. Cached flairs for this specific subreddit
        if (_subredditFlairCache.has(subreddit)) {
          _subredditFlairCache.get(subreddit).forEach(f => flairSet.add(f));
        }

        // 2. DOM elements scan (visible posts on current subreddit page)
        document.querySelectorAll(postSelector()).forEach(postEl => {
          extractFlairs(postEl).forEach(f => flairSet.add(f));
        });

        // 3. Post flair cache items explicitly matching this subreddit
        _postFlairCache.forEach(entry => {
          if (entry.subreddit && entry.subreddit.toLowerCase() === subreddit) {
            entry.flairs.forEach(f => flairSet.add(f));
          }
        });

        // 4. Fetch official API flairs for this subreddit (link_flair_v2 & hot fallback)
        try {
          const apiFlairs = await fetchSubredditFlairs(subreddit);
          apiFlairs.forEach(f => flairSet.add(f));
        } catch {}

        _subredditFlairCache.set(subreddit, flairSet);

      } else {
        // ── HOMEPAGE / GLOBAL FEED VIEW (e.g. www.reddit.com/ or /r/all) ───
        // Return flairs discovered on the current feed.

        // 1. DOM elements scan (visible posts on feed)
        document.querySelectorAll(postSelector()).forEach(postEl => {
          extractFlairs(postEl).forEach(f => flairSet.add(f));
        });

        // 2. Cached flairs from feed posts
        _postFlairCache.forEach(entry => {
          if (entry.flairs) {
            entry.flairs.forEach(f => flairSet.add(f));
          }
        });
      }

      sendResponse({
        flairs:    [...flairSet].sort((a, b) => String(a).localeCompare(String(b))),
        subreddit: subreddit || null,
        emojis:    Object.fromEntries(_emojiMap),
      });
    })();
    return true;
  }

  return true;
});

// ── Storage Change Listener ────────────────────────────────────────────────

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  const updated = {};
  if (changes.enabled)    updated.enabled    = changes.enabled.newValue;
  if (changes.filterMode) updated.filterMode = changes.filterMode.newValue;
  if (changes.profiles)   updated.profiles   = changes.profiles.newValue;

  if (Object.keys(updated).length === 0) return;

  _currentSettings = { ..._currentSettings, ...updated };
  const subreddit = getCurrentSubreddit();
  _currentSettings.blockedFlairs = getEffectiveBlockedFlairs(
    _currentSettings.profiles || [],
    subreddit
  );
  scanPosts(_currentSettings);
});

// ── Context Guard ─────────────────────────────────────────────────────────

function isContextAlive() {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

// ── Navigation Handler ─────────────────────────────────────────────────────

function handleNavigation(resetSession = true) {
  if (!isContextAlive() || !_currentSettings) return;

  if (resetSession) {
    try {
      chrome.runtime.sendMessage({ action: 'REPORT_TAB_NAVIGATED' }).catch(() => {});
    } catch {}

    _filteredPostKeys.clear();
    try {
      chrome.runtime.sendMessage({
        action: 'UPDATE_BADGE',
        count: 0,
        enabled: _currentSettings?.enabled !== false
      }).catch(() => {});
    } catch {}
    _postFlairCache.clear();
    _fetchedPostIds.clear();
    _pendingBatchPostIds.clear();
    if (_batchFetchTimer !== null) {
      clearTimeout(_batchFetchTimer);
      _batchFetchTimer = null;
    }
    document.querySelectorAll(`.${STUB_CLASS}`).forEach(s => s.remove());
  }

  const subreddit = getCurrentSubreddit();
  const profiles  = _currentSettings.profiles || [];

  _currentSettings.blockedFlairs = getEffectiveBlockedFlairs(profiles, subreddit);

  try {
    const profileId = getMatchingProfileId(profiles, subreddit);
    chrome.storage.local.set({ activeProfileId: profileId });
  } catch {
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
    extractEmbeddedScriptFlairs();
    scanPosts(_currentSettings);
    startObserver();
  }, delay);

  // ── Intercept History API (most reliable SPA detection) ──────────────────
  // Reddit uses pushState for intra-app navigation. By wrapping it we catch
  // every URL change before any soft-nav events fire.
  // The 400ms delay gives Reddit time to unmount old DOM before we scan.
  let _lastPathname = location.pathname;

  const _origPushState = history.pushState.bind(history);
  history.pushState = function (...args) {
    _origPushState(...args);
    if (location.pathname !== _lastPathname) {
      _lastPathname = location.pathname;
      setTimeout(() => handleNavigation(true), 400);
    }
  };

  // replaceState fires very frequently on Reddit (scroll position, pagination
  // cursors, etc.) — only act on it when the pathname actually changes.
  const _origReplaceState = history.replaceState.bind(history);
  history.replaceState = function (...args) {
    _origReplaceState(...args);
    if (location.pathname !== _lastPathname) {
      _lastPathname = location.pathname;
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
    if (location.pathname !== _lastPathname) {
      _lastPathname = location.pathname;
      setTimeout(() => handleNavigation(true), 300);
    }
  });

  // ── URL polling fallback (catches edge cases all others miss) ─────────────
  // Runs every 1.5 s with negligible CPU cost.
  const _pollInterval = setInterval(() => {
    if (!isContextAlive()) {
      clearInterval(_pollInterval);
      return;
    }
    if (location.pathname !== _lastPathname) {
      _lastPathname = location.pathname;
      handleNavigation(true);
    }
  }, 1500);
}

main();
