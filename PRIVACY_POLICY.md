# Privacy Policy — Reddit Flair Filter

*Last updated: July 2026*

## Data Collection
**Reddit Flair Filter** collects **no personal data**. No analytics, telemetry, user tracking, or remote logging of any kind is implemented or performed by this extension.

## Data Storage
All user settings (blocked flair lists, per-subreddit profiles, active filter mode, and session/lifetime counters) are stored exclusively on your local device using Chrome's local storage API (`chrome.storage.local`). This data is strictly private and is **never transmitted to any external server or third party**.

## Network Requests
This extension makes **no external network requests** to third-party servers. 

When you open the extension popup on a subreddit page, the content script retrieves available flairs directly from Reddit using read-only, same-origin browser requests:
1. **Primary Request:** `/r/{subreddit}/api/link_flair_v2.json` (Reddit's official flair template API)
2. **Fallback Request (if templates are restricted):** `/r/{subreddit}/hot.json?limit=25` (public post flair metadata)

**Characteristics of these requests:**
- Executed entirely within your browser's existing same-origin session on `reddit.com`
- Read-only queries for subreddit flair tag names
- Zero data is sent or saved to any external or third-party servers

## Permissions
The extension requests only the minimum permissions required to function:
- `storage`: Saves your blocked flair lists and profiles locally on your device.
- `activeTab`: Communicates settings to the active Reddit tab for instant filtering without page refresh.
- Host permissions (`reddit.com` & `old.reddit.com`): Allows the content script to detect and filter posts on Reddit.

## Changes
If this Privacy Policy is updated, the revised version will be published directly to this repository.

## Contact & Open Source
Reddit Flair Filter is open source. You can inspect the source code, verify all privacy claims, or submit inquiries via GitHub:
- **Repository & Issues:** Open an issue on GitHub.
