<div align="center">
  <a href="https://chromewebstore.google.com/detail/agkmelnndepjnnhockpepoeonceleodi">
    <img src="icons/icon128.png" alt="Reddit Flair Filter" width="128" height="128" />
  </a>

  <h1>Reddit Flair Filter</h1>

  > **Hide Reddit posts by flair — instantly, privately, and persistently.**

  A Manifest V3 Chrome extension that lets you block Reddit posts by their flair tag. Create per-subreddit profiles, let the filter auto-switch as you navigate, and track how much noise you've cut out — all without a single network request leaving your device.

  ![Chrome Extension](https://img.shields.io/badge/Chrome-Extension-orange?logo=googlechrome&amp;logoColor=white)
  ![Manifest V3](https://img.shields.io/badge/Manifest-V3-blue)
  ![No tracking](https://img.shields.io/badge/No_tracking-%E2%9C%93-green)
  ![Vanilla JS](https://img.shields.io/badge/Vanilla-JS-yellow)

  [**Install from Chrome Web Store →**](https://chromewebstore.google.com/detail/agkmelnndepjnnhockpepoeonceleodi)
</div>

---

### Jump to:

1. [Features](#features)
2. [Installation](#installation)
3. [Usage](#usage)
4. [Filter Modes](#filter-modes)
5. [Permissions Explained](#permissions-explained)
6. [File Structure](#file-structure)
7. [How It Works](#how-it-works)
8. [Privacy](#privacy)
9. [Contributing](#contributing)
10. [License](#license)

---

## Features

### Core Filtering
- **Block by flair** — add any flair text; matched posts disappear instantly from the feed
- **Exact case-insensitive matching** — blocking `"Discussion"` hides posts flaired exactly as `"Discussion"` or `"discussion"`, but not `"Manga Discussion"`
- **Two filter modes**
  - **Remove** — post is completely hidden (`display: none`)
  - **Collapse** — post shrinks to a labelled bar; click it to reveal the post
- **Master on/off toggle** — restores all hidden posts instantly; keyboard shortcut `Alt+Shift+F`

### Subreddit Profiles
- **Multiple profiles** — create separate blocklists for different subreddits
- **Auto-switching** — when you navigate to a subreddit, the popup and filter automatically activate the matching profile
- **General fallback** — when no subreddit profile matches (or on the home feed, r/all, r/popular), the General profile's blocklist is used
- **Inline rename** — click a profile name to rename it directly
- **Subreddit chips** — attach one or more subreddits to a profile; remove them with a single click

### Smart Suggestions
- **Full flair list** — the "Flairs on this page" section fetches every flair available in the subreddit via Reddit's own API, not just what's visible on screen
- **One-click blocking** — click any suggested flair chip to add it to the blocklist instantly

### Counters
- **Session count** — cumulative posts hidden during your browsing session; resets when all Reddit tabs are closed, when Chrome is reopened, or when the filter is toggled off
- **Lifetime count** — total posts hidden since installation; only ever increases
- **Rules count** — number of active blocked flairs in the current profile

### Navigation
- **SPA-aware** — works through Reddit's client-side routing with no page reload needed
- **Infinite scroll** — a debounced `MutationObserver` (120ms) catches and filters posts as they load
- **Deferred flair hydration** — attribute watching catches flairs that Reddit loads after the initial render
- **Both Reddits** — works on `www.reddit.com` and `old.reddit.com`

### Data &amp; Privacy
- **Export / Import** — back up and restore all profiles and settings as a JSON file
- **Zero tracking** — no analytics, no telemetry, no external requests of any kind
- **All data local** — everything lives in `chrome.storage.local` on your device

---

## Installation

### From the Chrome Web Store *(recommended)*
1. Visit the [Chrome Web Store listing](https://chromewebstore.google.com/detail/agkmelnndepjnnhockpepoeonceleodi)
2. Click **Add to Chrome**
3. Pin the extension via the puzzle-piece icon in your toolbar

### From Source (Developer Mode)
1. Clone or download this repository and extract it
2. Open Chrome → `chrome://extensions`
3. Enable **Developer mode** (top-right toggle)
4. Click **Load unpacked** → select the `reddit-flair-filter` folder

> Note: All required Inter fonts and extension icons are pre-bundled in the repository. `bundle-fonts.ps1` and `generate-icons.js` are dev scripts used during build packaging.

---

## Usage

### Block a flair
1. Navigate to any Reddit page (e.g. `reddit.com/r/gaming`)
2. Click the **Flair Filter** icon in your toolbar
3. Use the **"Flairs on this page"** chips to block a flair with one click, **or** type a flair name in the input and click **Add**
4. Posts with that flair disappear from the feed immediately

### Use subreddit profiles
1. Click **+** in the profile bar to create a new profile
2. Click the profile name to rename it (e.g. "Gaming")
3. Navigate to a subreddit, then click **+ Add r/subreddit** in the profile detail to attach it
4. Add blocked flairs — they only apply when you're on that subreddit
5. The extension auto-switches profiles as you navigate

### Keyboard shortcut
Press **`Alt + Shift + F`** on any Reddit page to toggle the filter on or off.

### Export / Import
- **Export**: popup → **Data** → **Export settings**
- **Import**: popup → **Data** → **Import settings**

---

## Filter Modes

| Mode | Behaviour |
|---|---|
| **Remove** | Post is completely hidden. The feed looks as if the post never existed. |
| **Collapse** | Post collapses to a thin orange bar showing the matched flair name. Click it to reveal the full post. |

---

## Permissions Explained

| Permission | Why it's needed |
|---|---|
| `storage` | Saves all profiles, blocked flairs, filter mode, and toggle state locally. Nothing is sent to a server. |
| `activeTab` | Allows the popup to send messages to the current Reddit tab so changes take effect instantly without a reload. |
| Host: `*://www.reddit.com/*` | Allows the content script to run on modern Reddit pages. |
| Host: `*://old.reddit.com/*` | Allows the content script to run on Old Reddit. |

**No browsing history is read. No data ever leaves your device.**

---

## File Structure

```
reddit-flair-filter/
├── manifest.json        # MV3 manifest
├── content.js           # DOM scanner, MutationObserver, SPA navigation hooks
├── popup.html           # Extension popup markup
├── popup.js             # Popup logic — profiles, storage, UI, messaging
├── styles.css           # Dark glassmorphism theme (local fonts, no CDN)
├── background.js        # Service worker — install defaults, badge, keyboard shortcut
├── fonts/               # Pre-bundled Inter font files
│   ├── inter-400.ttf
│   ├── inter-500.ttf
│   ├── inter-600.ttf
│   └── inter-700.ttf
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
├── bundle-fonts.ps1     # Dev: downloads Inter font locally (run once before publishing)
└── generate-icons.js    # Dev: generates icon PNGs from canvas
```

---

## How It Works

1. On every Reddit page load, `content.js` reads settings from `chrome.storage.local` and scans all `<shreddit-post>` or `div.thing` elements.
2. A `MutationObserver` watches the feed for newly loaded posts (infinite scroll), debounced at 120ms. It also watches for attribute changes on flair-related attributes (`flair-text`, `post-flair-text`, etc.) to catch flairs that Reddit hydrates after the initial render.
3. For posts with no visible flair, the extension falls back to a batch `/api/info.json` query to resolve flair data from Reddit's API.
4. When you change anything in the popup, it writes to `chrome.storage.local` **and** sends a `SETTINGS_UPDATED` message directly to the content script — no reload needed.
5. On SPA navigation, `content.js` intercepts `history.pushState`, listens for `soft-nav:end`, and polls the URL every 1.5s as a fallback. The matching subreddit profile activates and `activeProfileId` is written to storage. The open popup reacts via `chrome.storage.onChanged`.
6. The flair suggestion list merges a DOM scan with a call to Reddit's `/r/{sub}/api/link_flair_v2.json` endpoint — the same one Reddit's own UI uses — within the browser's same-origin context.

---

## Privacy

- All data is stored locally via `chrome.storage.local`
- The only network requests are same-origin calls to Reddit's own API endpoints (`/api/link_flair_v2.json` and `/api/info.json`) when resolving flair data — read-only metadata, using your browser's existing session
- No analytics, no telemetry, no remote code, no external servers

---

## Contributing

Pull requests are welcome.

1. Fork the repository
2. Make your changes in a feature branch
3. Test on both `www.reddit.com` and `old.reddit.com`
4. Open a pull request with a clear description of changes

Please do not introduce external dependencies — the extension is intentionally dependency-free.

---

## License

MIT — see [LICENSE](LICENSE) for details.
