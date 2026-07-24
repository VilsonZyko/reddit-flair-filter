/**
 * Reddit Flair Filter — Popup Script
 *
 * Manages:
 *  - Subreddit profiles: CRUD, inline rename, subreddit attachment, auto-switch
 *  - Per-profile blocked flair lists
 *  - Session + Lifetime hidden post counts
 *  - Flair suggestions from active page (DOM scan + Reddit API via content.js)
 *  - Settings persistence and live notification to content scripts
 */

'use strict';

// ── DOM References ─────────────────────────────────────────────────────────
const masterToggle    = document.getElementById('masterToggle');
const toggleLabel     = document.getElementById('toggleLabel');
const flairInput      = document.getElementById('flairInput');
const addBtn          = document.getElementById('addBtn');
const inputHint       = document.getElementById('inputHint');
const flairList       = document.getElementById('flairList');
const emptyState      = document.getElementById('emptyState');
const clearAllBtn     = document.getElementById('clearAllBtn');
const sessionCountEl  = document.getElementById('sessionCount');
const lifetimeCountEl = document.getElementById('lifetimeCount');
const rulesCount      = document.getElementById('rulesCount');
const modeRadios      = document.querySelectorAll('input[name="filterMode"]');
const exportBtn       = document.getElementById('exportBtn');
const importBtn       = document.getElementById('importBtn');
const importFile      = document.getElementById('importFile');
const suggestSection  = document.getElementById('suggestSection');
const suggestList     = document.getElementById('suggestList');
// Profile elements
const profileTabs      = document.getElementById('profileTabs');
const newProfileBtn    = document.getElementById('newProfileBtn');
const profileDetail    = document.getElementById('profileDetail');
const profileDetailName= document.getElementById('profileDetailName');
const addSubredditBtn  = document.getElementById('addSubredditBtn');
const deleteProfileBtn = document.getElementById('deleteProfileBtn');
const subTags          = document.getElementById('subTags');

// ── State ──────────────────────────────────────────────────────────────────
let state = {
  enabled:         true,
  filterMode:      'remove',
  profiles:        [{ id: 'global', name: 'Global', subreddits: [], blockedFlairs: [] }],
  activeProfileId: 'global',
};

let _currentSubreddit = null; // set once GET_PAGE_FLAIRS responds
let _lastSuggestions  = [];

// ── Helpers ────────────────────────────────────────────────────────────────
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

function getActiveProfile() {
  return state.profiles.find(p => p.id === state.activeProfileId) || state.profiles[0];
}

function generateId() {
  return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}

// ── Init ───────────────────────────────────────────────────────────────────
async function init() {
  const stored = await chrome.storage.local.get([
    'enabled', 'filterMode', 'profiles', 'activeProfileId',
    'hiddenCount', 'lifetimeHiddenCount',
    'blockedFlairs', // old format — migration
  ]);

  state.enabled    = stored.enabled    !== undefined ? stored.enabled    : true;
  state.filterMode = stored.filterMode || 'remove';

  // Migration: build profiles from old flat blockedFlairs key if needed
  if (Array.isArray(stored.profiles) && stored.profiles.length > 0) {
    state.profiles = stored.profiles;
  } else {
    state.profiles = [{
      id:            'global',
      name:          'Global',
      subreddits:    [],
      blockedFlairs: stored.blockedFlairs || [],
    }];
  }

  // Validate activeProfileId
  state.activeProfileId = stored.activeProfileId || 'global';
  if (!state.profiles.find(p => p.id === state.activeProfileId)) {
    state.activeProfileId = 'global';
  }

  // Quick stats from storage (refined below via live DOM query)
  sessionCountEl.textContent  = stored.hiddenCount        ?? 0;
  lifetimeCountEl.textContent = stored.lifetimeHiddenCount ?? 0;

  applyStateToUI();
  renderProfiles();
  renderList();
  updateStats();

  // Accurate session count from active tab's live DOM
  requestAccurateCount();

  // Flair suggestions + subreddit detection + profile auto-switch
  requestPageFlairs();
}

// ── Accurate session count ─────────────────────────────────────────────────
async function requestAccurateCount() {
  try {
    const tab = await getActiveTab();
    if (!tab?.id) return;
    const response = await chrome.tabs.sendMessage(tab.id, { action: 'GET_HIDDEN_COUNT' });
    if (response?.count !== undefined) {
      sessionCountEl.textContent = response.count;
    }
  } catch { /* Non-Reddit tab — keep stored value */ }
}

// ── UI State Application ───────────────────────────────────────────────────
function applyStateToUI() {
  masterToggle.checked = state.enabled;
  toggleLabel.textContent = state.enabled ? 'ON' : 'OFF';
  toggleLabel.classList.toggle('off', !state.enabled);
  document.body.classList.toggle('filter-off', !state.enabled);
  modeRadios.forEach(r => { r.checked = r.value === state.filterMode; });
}

// ── Profile Rendering ──────────────────────────────────────────────────────
function renderProfiles() {
  profileTabs.innerHTML = '';

  state.profiles.forEach(prof => {
    const tab = document.createElement('button');
    tab.className = 'profile-tab' + (prof.id === state.activeProfileId ? ' active' : '');
    tab.textContent = prof.name;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(prof.id === state.activeProfileId));

    const subHint = prof.id === 'global'
      ? 'Applies everywhere unless a subreddit profile matches'
      : prof.subreddits.length > 0
        ? 'r/' + prof.subreddits.join(', r/')
        : 'No subreddits assigned yet — add one below';
    tab.title = subHint;
    tab.addEventListener('click', () => selectProfile(prof.id));
    profileTabs.appendChild(tab);
  });

  renderProfileDetail();
}

function selectProfile(profileId) {
  state.activeProfileId = profileId;
  renderProfiles();
  renderList();
  renderSuggestions(_lastSuggestions);
  // Persist activeProfileId without notifying content scripts —
  // switching the popup view doesn't change what's currently being filtered.
  chrome.storage.local.set({ activeProfileId: profileId });
}

function renderProfileDetail() {
  const prof     = getActiveProfile();
  const isGlobal = prof.id === 'global';

  profileDetail.classList.toggle('hidden', isGlobal);
  if (isGlobal) return;

  // Inline-editable name
  profileDetailName.textContent = prof.name;

  // Subreddit chips
  subTags.innerHTML = '';
  prof.subreddits.forEach(sub => {
    const tag       = document.createElement('span');
    tag.className   = 'sub-tag';

    const nameSpan  = document.createElement('span');
    nameSpan.textContent = `r/${sub}`;

    const removeBtn = document.createElement('button');
    removeBtn.className = 'sub-tag-remove';
    removeBtn.setAttribute('aria-label', `Remove r/${sub} from this profile`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => removeSubredditFromProfile(sub));

    tag.appendChild(nameSpan);
    tag.appendChild(removeBtn);
    subTags.appendChild(tag);
  });

  // "Add this subreddit" button — only shown when on a subreddit not yet added
  if (_currentSubreddit &&
      !prof.subreddits.some(s => s.toLowerCase() === _currentSubreddit.toLowerCase())) {
    addSubredditBtn.textContent = `+ Add r/${_currentSubreddit}`;
    addSubredditBtn.classList.remove('hidden');
  } else {
    addSubredditBtn.classList.add('hidden');
  }
}

// ── Profile CRUD ───────────────────────────────────────────────────────────
function createProfile() {
  const id = generateId();
  state.profiles.push({
    id,
    name:          `Profile ${state.profiles.length}`,
    subreddits:    [],
    blockedFlairs: [],
  });
  state.activeProfileId = id;
  renderProfiles();
  renderList();
  renderSuggestions(_lastSuggestions);
  persist();
  // Focus name field so the user can rename immediately
  setTimeout(() => profileDetailName?.focus(), 60);
}

function deleteActiveProfile() {
  if (state.activeProfileId === 'global') return;
  const name = getActiveProfile().name;
  state.profiles = state.profiles.filter(p => p.id !== state.activeProfileId);
  state.activeProfileId = 'global';
  renderProfiles();
  renderList();
  renderSuggestions(_lastSuggestions);
  persist();
  showHint(`"${name}" deleted.`, 'success');
}

function addSubredditToProfile(subreddit) {
  const prof = getActiveProfile();
  if (!prof || prof.id === 'global' || !subreddit) return;
  const lc = subreddit.toLowerCase();
  if (prof.subreddits.some(s => s.toLowerCase() === lc)) return;
  prof.subreddits.push(subreddit);
  renderProfileDetail();
  persist();
}

function removeSubredditFromProfile(sub) {
  const prof = getActiveProfile();
  if (!prof) return;
  prof.subreddits = prof.subreddits.filter(s => s !== sub);
  renderProfileDetail();
  persist();
}

// ── Inline profile name editing ────────────────────────────────────────────
profileDetailName.addEventListener('blur', () => {
  const prof = getActiveProfile();
  if (!prof || prof.id === 'global') return;
  const newName = profileDetailName.textContent.trim();
  if (newName && newName !== prof.name) {
    prof.name = newName;
    renderProfiles();
    persist();
  } else {
    profileDetailName.textContent = prof.name; // revert if empty
  }
});

profileDetailName.addEventListener('keydown', e => {
  if (e.key === 'Enter')  { e.preventDefault(); profileDetailName.blur(); }
  if (e.key === 'Escape') {
    profileDetailName.textContent = getActiveProfile().name;
    profileDetailName.blur();
  }
});

// ── Profile events ─────────────────────────────────────────────────────────
newProfileBtn.addEventListener('click', createProfile);
deleteProfileBtn.addEventListener('click', deleteActiveProfile);
addSubredditBtn.addEventListener('click', () => addSubredditToProfile(_currentSubreddit));

// ── Render Blocked Flairs ──────────────────────────────────────────────────
function renderList() {
  const prof   = getActiveProfile();
  const flairs = prof.blockedFlairs;

  flairList.innerHTML = '';

  const hasFlairs = flairs.length > 0;
  emptyState.classList.toggle('hidden', hasFlairs);
  clearAllBtn.style.display = hasFlairs ? 'inline-flex' : 'none';
  rulesCount.textContent = flairs.length;

  // Section heading reflects the active profile
  const listHeading = document.getElementById('listHeading');
  if (listHeading) {
    listHeading.textContent = prof.id === 'global'
      ? 'Blocked Flairs'
      : `Blocked — ${prof.name}`;
  }

  flairs.forEach((flair, idx) => {
    const li = document.createElement('li');
    li.className = 'flair-item';
    li.dataset.index = idx;

    const badge = document.createElement('span');
    badge.className = 'flair-badge';
    badge.title = flair;

    const dot = document.createElement('span');
    dot.className = 'flair-badge-dot';
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode(flair));

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn btn-icon-only';
    deleteBtn.setAttribute('aria-label', `Remove "${flair}" from blocklist`);
    deleteBtn.title = 'Remove';
    deleteBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    deleteBtn.addEventListener('click', () => removeFlair(flair, li));

    li.appendChild(badge);
    li.appendChild(deleteBtn);
    flairList.appendChild(li);
  });
}

// ── Stats ──────────────────────────────────────────────────────────────────
function updateStats() {
  rulesCount.textContent = getActiveProfile().blockedFlairs.length;
}

// ── Save & Notify ──────────────────────────────────────────────────────────
async function persist() {
  await chrome.storage.local.set({
    enabled:         state.enabled,
    filterMode:      state.filterMode,
    profiles:        state.profiles,
    activeProfileId: state.activeProfileId,
  });
  notifyContentScript();
  updateStats();
}

async function notifyContentScript() {
  try {
    const tab = await getActiveTab();
    if (!tab?.id) return;
    await chrome.tabs.sendMessage(tab.id, {
      action:     'SETTINGS_UPDATED',
      enabled:    state.enabled,
      filterMode: state.filterMode,
      profiles:   state.profiles,
    });
  } catch { /* Non-Reddit tab — ignore */ }
}

// ── Master Toggle ──────────────────────────────────────────────────────────
masterToggle.addEventListener('change', () => {
  state.enabled = masterToggle.checked;
  applyStateToUI();
  persist();
});

// ── Filter Mode ────────────────────────────────────────────────────────────
modeRadios.forEach(radio => {
  radio.addEventListener('change', () => {
    if (radio.checked) { state.filterMode = radio.value; persist(); }
  });
});

// ── Add Flair ──────────────────────────────────────────────────────────────
function addFlair(raw) {
  raw = (typeof raw === 'string' ? raw : flairInput.value).trim();
  if (!raw) { showHint('Please enter a flair name.', 'error'); return; }

  const prof       = getActiveProfile();
  const normalised = raw.toLowerCase();
  if (prof.blockedFlairs.some(f => f.toLowerCase() === normalised)) {
    showHint(`"${raw}" is already blocked.`, 'error');
    return;
  }

  prof.blockedFlairs.push(raw);
  flairInput.value = '';
  showHint(`"${raw}" added to blocklist.`, 'success');
  renderList();
  persist();
  renderSuggestions(_lastSuggestions);
}

addBtn.addEventListener('click', () => addFlair());
flairInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') addFlair();
  else clearHint();
});

// ── Remove Flair ───────────────────────────────────────────────────────────
function removeFlair(flairText, liEl) {
  const prof = getActiveProfile();
  prof.blockedFlairs = prof.blockedFlairs.filter(f => f !== flairText);
  persist();
  showHint(`"${flairText}" removed.`, 'success');
  renderSuggestions(_lastSuggestions);

  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) { renderList(); return; }

  liEl.classList.add('removing');
  const fallback = setTimeout(() => renderList(), 250);
  liEl.addEventListener('animationend', () => {
    clearTimeout(fallback);
    renderList();
  }, { once: true });
}

// ── Clear All ──────────────────────────────────────────────────────────────
clearAllBtn.addEventListener('click', () => {
  const prof = getActiveProfile();
  if (prof.blockedFlairs.length === 0) return;
  prof.blockedFlairs = [];
  renderList();
  persist();
  showHint('All blocked flairs cleared.', 'success');
  renderSuggestions(_lastSuggestions);
});

// ── Hint Helpers ──────────────────────────────────────────────────────────
let hintTimer = null;

function showHint(msg, type = '') {
  clearTimeout(hintTimer);
  inputHint.textContent = msg;
  inputHint.className   = 'input-hint ' + type;
  hintTimer = setTimeout(clearHint, 3000);
}

function clearHint() {
  inputHint.textContent = '';
  inputHint.className   = 'input-hint';
}

// ── Live Count + Profile Updates from storage ─────────────────────────────
chrome.storage.onChanged.addListener((changes) => {
  if (changes.hiddenCount?.newValue !== undefined) {
    sessionCountEl.textContent = changes.hiddenCount.newValue;
  }
  if (changes.lifetimeHiddenCount?.newValue !== undefined) {
    lifetimeCountEl.textContent = changes.lifetimeHiddenCount.newValue;
  }
  // SPA navigation: content.js writes activeProfileId when the URL changes
  if (changes.activeProfileId?.newValue !== undefined) {
    const newId = changes.activeProfileId.newValue;
    if (newId !== state.activeProfileId) {
      state.activeProfileId = newId;
      renderProfiles();
      renderList();
      updateStats();
      renderSuggestions(_lastSuggestions);
    }
  }
  // Reflect profile changes made by keyboard shortcut or another popup instance
  if (changes.profiles?.newValue) {
    state.profiles = changes.profiles.newValue;
    renderProfiles();
    renderList();
    updateStats();
  }
  if (changes.enabled?.newValue !== undefined) {
    state.enabled = changes.enabled.newValue;
    applyStateToUI();
  }
});

// ── Flair Suggestions ─────────────────────────────────────────────────────
async function requestPageFlairs() {
  try {
    const tab = await getActiveTab();
    if (!tab?.id) return;
    const response = await chrome.tabs.sendMessage(tab.id, { action: 'GET_PAGE_FLAIRS' });

    _currentSubreddit = response?.subreddit || null;

    // Auto-switch to a matching subreddit profile if one exists
    if (_currentSubreddit) {
      const matching = state.profiles.find(p =>
        p.id !== 'global' &&
        p.subreddits.some(s => s.toLowerCase() === _currentSubreddit.toLowerCase())
      );
      if (matching && matching.id !== state.activeProfileId) {
        state.activeProfileId = matching.id;
        chrome.storage.local.set({ activeProfileId: matching.id });
        renderProfiles();
        renderList();
        updateStats();
      }
    }

    // Refresh detail now that we know the subreddit
    renderProfileDetail();

    if (Array.isArray(response?.flairs) && response.flairs.length > 0) {
      _lastSuggestions = response.flairs;
      renderSuggestions(_lastSuggestions);
    }
  } catch { /* Non-Reddit tab — suggestions + subreddit detection skipped */ }
}

function renderSuggestions(flairs) {
  if (!flairs || flairs.length === 0) return;

  const prof      = getActiveProfile();
  const available = flairs.filter(f => {
    const fl = f.toLowerCase();
    return !prof.blockedFlairs.some(b => b.toLowerCase() === fl);
  });

  if (available.length === 0) { suggestSection.classList.add('hidden'); return; }

  suggestSection.classList.remove('hidden');
  suggestList.innerHTML = '';

  available.forEach(flair => {
    const chip = document.createElement('button');
    chip.className = 'suggest-chip';
    chip.type      = 'button';
    chip.title     = `Block "${flair}"`;
    chip.textContent = flair;
    chip.setAttribute('aria-label', `Add "${flair}" to blocklist`);
    chip.addEventListener('click', () => addFlair(flair));
    suggestList.appendChild(chip);
  });
}

// ── Export / Import ───────────────────────────────────────────────────────
exportBtn.addEventListener('click', () => {
  const payload = JSON.stringify({
    enabled:    state.enabled,
    filterMode: state.filterMode,
    profiles:   state.profiles,
  }, null, 2);
  const blob   = new Blob([payload], { type: 'application/json' });
  const url    = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href     = url;
  anchor.download = 'reddit-flair-filter-settings.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showHint('Settings exported.', 'success');
});

importBtn.addEventListener('click', () => importFile.click());

importFile.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());

    if (typeof parsed.enabled === 'boolean')   state.enabled    = parsed.enabled;
    if (parsed.filterMode === 'remove' || parsed.filterMode === 'collapse')
      state.filterMode = parsed.filterMode;

    if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
      // New format
      state.profiles = parsed.profiles.filter(p => p.id && p.name && Array.isArray(p.blockedFlairs));
      if (!state.profiles.find(p => p.id === 'global')) {
        state.profiles.unshift({ id: 'global', name: 'Global', subreddits: [], blockedFlairs: [] });
      }
    } else if (Array.isArray(parsed.blockedFlairs)) {
      // Old single-profile format — load into global
      const globalProf = state.profiles.find(p => p.id === 'global');
      if (globalProf) {
        globalProf.blockedFlairs = parsed.blockedFlairs
          .filter(f => typeof f === 'string' && f.trim())
          .map(f => f.trim());
      }
    }

    state.activeProfileId = 'global';
    applyStateToUI();
    renderProfiles();
    renderList();
    persist();
    renderSuggestions(_lastSuggestions);
    showHint('Imported successfully.', 'success');
  } catch {
    showHint('Import failed — file is not valid JSON.', 'error');
  }
  e.target.value = '';
});

// ── Boot ──────────────────────────────────────────────────────────────────
init();
