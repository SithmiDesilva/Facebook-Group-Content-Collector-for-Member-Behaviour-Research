# Facebook Group Content Collector for Member Behaviour Research

A Chrome extension (Manifest V3) that helps authorised members collect a fair, auditable sample of Facebook group discussions for research.

The collector browses a Facebook group normally. The extension sits in a side panel, reads the post currently on screen, and records it only when the collector presses **Capture**, **Skip** or **Needs Review**. Each run continues until exactly **150 substantive posts** are captured. Every post encountered along the way is logged in a ledger, so the sample cannot be cherry-picked.

> **This is not a scraper.** The extension never scrolls, clicks, navigates or calls Facebook APIs on its own. It only reads content that is already loaded on the page the user is viewing.

---

## Before you use it

Group membership does not mean automated collection is allowed. Before running the extension in any group, confirm:

- the group's rules and, where needed, the group admin's permission
- TilliT's legal and privacy sign-off for the study
- the data retention period and who may access exports

See Meta's guidance on automated collection: https://www.facebook.com/help/463983701520800

---

## Compliance boundary

| The extension never | How this is enforced |
| --- | --- |
| Scrolls, clicks, expands comments or paginates | ESLint bans `click()`, `dispatchEvent`, `scrollTo`, `scrollIntoView`, `history.pushState` and similar in `content/` and `lib/`. A unit test scans the shipped files as a second check. |
| Calls Facebook APIs or intercepts traffic | No `fetch` or `XMLHttpRequest` in content scripts. No `webRequest`, `debugger` or `declarativeNetRequest` permissions. Extension pages use CSP `connect-src 'none'`. |
| Reads cookies, tokens or Facebook's storage | No `cookies` permission. `document.cookie`, `localStorage` and `sessionStorage` are lint-banned in content scripts. |
| Acts without the user | Captures start only from side-panel buttons or keyboard shortcuts. The `MutationObserver` only refreshes detection and badges. |
| Sends data anywhere | No analytics, no telemetry, no server. All data stays on the collector's machine until they export it. |

---

## Features

- **Persistent side panel** showing the extension version, group code, collector ID, a `CAPTURED x/150` progress bar, and encountered, skipped, needs-review, duplicates-blocked and warning counts.
- **Current-post panel** showing the permalink, text length, visible time, outbound links, reported vs captured comments and replies, remaining collapsed controls, "See more" state, comment-sort label and parser warnings.
- **Actions:** Capture, Skip (reason required), Needs Review, Undo Last, Recapture Current, Export Checkpoint, Finalise Run, Run QA, Self Test.
- **Keyboard shortcuts** (configurable at `chrome://extensions/shortcuts`):
  - `Alt+Shift+C` Capture
  - `Alt+Shift+S` Skip
  - `Alt+Shift+R` Needs Review
- **On-page badges** (`NEW`, `CAPTURED #042`, `SKIPPED`, `REVIEW`) rendered in Shadow DOM. They are visual only and never change Facebook.
- **Duplicate blocking** by post ID, then canonical URL, then a normalised content hash.
- **Revision history:** Recapture creates a linked revision. Nothing is silently overwritten.
- **Crash-safe storage:** every action is committed to IndexedDB immediately. Runs survive tab changes, SPA navigation, service-worker suspension and browser restarts.
- **Checkpoint prompts** at 25, 50, 75, 100, 125 and 150 captures.
- **Built-in QA** that matches the standalone Node validator exactly.

---

## Requirements

- Google Chrome **116 or later** (Side Panel API, plus `sidePanel.open()` from a keyboard shortcut)
- Node.js 20+ and npm (development, tests and CLI tools only)

---

## Developer setup

```bash
git clone <repo-url> tillit-fb-research-collector
cd tillit-fb-research-collector
npm install
```

| Command | What it does |
| --- | --- |
| `npm run lint` | ESLint, including the no-interaction rules |
| `npm run typecheck` | `tsc --checkJs` over JSDoc-typed JavaScript |
| `npm test` | Vitest unit and fixture tests (jsdom, fake-indexeddb) |
| `npm run release` | Bumps the version, builds the release ZIP and writes its SHA-256 |

The extension runs directly from source. There is no runtime bundler and no remote code.

### Load the extension in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select the repository root (the folder containing `manifest.json`).
4. Pin the extension and click its icon to open the side panel.
5. Open a Facebook group you are authorised to view and click **Self Test**. Every check should pass.

After changing the manifest, service worker or content scripts, click **Reload** on `chrome://extensions` and refresh any open Facebook tabs.

---

## Project structure

```
manifest.json
service-worker.js          Message router, keyboard commands, the only writer to storage
content/
  detector.js              Finds posts, the current post, collapsed controls, sort label
  extractor.js             Parser strategy registry: extract(postEl) returns fields + warnings
  strategies/              The only Facebook-specific code (per-layout strategy + locale table)
  overlay.js               Shadow DOM status badges
  bridge.js                Messaging, MutationObserver, URL-change watcher
  content.css              Overlay host positioning only
sidepanel/                 Side panel UI (renders text with textContent only)
lib/                       Shared, DOM-free and Chrome-free code (also used by Node tools)
  schema.js                Types, enums, validator, SCHEMA_VERSION
  storage.js               IndexedDB stores, transactions, audit log
  normalize.js, hash.js    URL/text normalisation, SHA-256
  qa.js                    QA rules and identity scan
  export.js                CSV, JSONL and ZIP writers
  pseudonym.js             Disabled stub (see Privacy)
tests/
  fixtures/                Sanitised HTML snippets + expected JSON
  unit/                    Unit tests
tools/
  validate-export.mjs      Standalone package validator
  merge-runs.mjs           Combines validated runs into a master dataset
docs/
  operator-guide.md        For collectors
  developer-guide.md       For maintainers
```

---

## Permissions

| Permission | Why |
| --- | --- |
| `sidePanel` | Persistent collector UI |
| `storage` | Settings and the active run pointer |
| `downloads` | Saves export ZIPs with a fixed file name |
| Host `https://www.facebook.com/*` (content script on group and permalink pages) | Reads the loaded post DOM |

Not requested: `cookies`, `webRequest`, `debugger`, `scripting`, `tabs`, `<all_urls>`. `unlimitedStorage` is added only if testing shows large runs exceed normal quotas.

---

## Data and exports

Run data lives in IndexedDB (`runs`, `records`, `audit`, `meta`). Small settings live in `chrome.storage.local`.

**Sequencing**

- Every encountered post gets `encounter_sequence` 1, 2, 3, and so on.
- Only captured substantive posts get `sample_sequence` 1 to 150.
- A run cannot be finalised unless the sample sequence is exactly 1 to 150 with no gaps or duplicates.

**Skip reasons:** `ADMIN_HOUSEKEEPING`, `SPAM_OR_SCAM`, `DUPLICATE_OR_REPOST`, `OFF_TOPIC`, `NO_SUBSTANTIVE_CONTENT`, `INACCESSIBLE_OR_DELETED`, `OTHER` (note required).

**Export package:** `TILLIT_FB_<groupCode>_<collectorId>_<YYYYMMDD>_v<extensionVersion>.zip`

| File | Contents |
| --- | --- |
| `run_manifest.json` | Run identity, sort label, versions, timestamps, totals |
| `dataset.jsonl` | Every encountered record, including revisions (one JSON object per line) |
| `posts.csv` | Captured-post summary |
| `comments.csv` | One row per comment or reply, with parent and depth |
| `ledger.csv` | Every encountered post, its status and skip reason |
| `qa_report.json` | Validation result and quality metrics |
| `checksums.sha256` | Checksums for every file in the package |
| `README.txt` | Field dictionary and known exceptions |

CSVs are UTF-8 with a BOM, follow RFC 4180 quoting, and guard cells against formula injection.

---

## Quality assurance

Run QA from the side panel, or validate a package independently:

```bash
node tools/validate-export.mjs path/to/TILLIT_FB_GF_US_01_TM03_20260930_v1.0.0.zip
```

A run **fails** if:

- the final run does not have exactly 150 captured posts
- `sample_sequence` is not exactly 1 to 150
- two captured posts share a post ID or URL
- a ledger row has no status, or a skip has no reason
- a captured post has no source reference and no documented exception
- a captured post has empty text and is not marked media-only
- a critical parser warning is unresolved
- raw identity data appears in the export
- the schema is invalid or a checksum does not match

The report also lists missing URL and time fields, the comment-count distribution, partial threads, records captured with collapsed controls or a relevance-ranked comment sort, revision counts, and the parser strategies used.

### Merging validated runs

```bash
node tools/merge-runs.mjs \
  --input ./validated-runs \
  --output ./master-output \
  --fail-on-critical-warning
```

This produces `master_posts.jsonl`, `master_posts.csv`, `master_comments.csv`, `master_group_summary.csv` and `merge_report.json`.

- Raw packages are never modified.
- Cross-group duplicates are flagged, not deleted.
- Incompatible schema versions fail unless a migration exists in `tools/migrations/`.

---

## Privacy

Standard exports contain **no** participant names, profile URLs, profile images, Facebook user IDs, emails or phone numbers. Three layers enforce this:

1. **By construction.** The extractor has no field that can hold author data. Author elements are used only to find comment boundaries.
2. **Before saving.** An identity scan redacts emails, phone numbers, profile links and @mentions to `[EMAIL]`, `[PHONE]`, `[PROFILE_LINK]` and `[MENTION]`.
3. **Before export.** The same scan runs again, and any hit fails QA.

**Known limitation:** names typed as plain text inside posts or comments are not removed.

A pseudonymous participant-hash mode exists only as a disabled stub. It requires a separately privacy-reviewed build.

**Fixtures** in `tests/fixtures/` must use placeholder names (`Member A`, `Member B`) and invented text. Never commit real member data or captured datasets to this repository.

---

## Testing

Tests cover:

- **Post types:** normal posts, expanded and collapsed "See more", media-only posts, link shares.
- **Threads:** nested replies, deleted comments, partial threads, relevance-sort warnings.
- **Workflow:** duplicate detection by ID, URL and hash; undo and recapture history.
- **Resilience:** SPA navigation and observer refresh, restart recovery.
- **Exports and privacy:** export round trips, privacy checks, the final count of 150.
- **Compliance:** a static no-interaction check.

Fixtures model Facebook's markup. A parser strategy is only considered verified once a developer has also checked it against a live group. Record those checks in `docs/developer-guide.md`.

---

## Release and versioning

- Follow semantic versioning. The same version string must appear in `manifest.json`, this README and every export.
- A release is a ZIP of the extension source (no tests with private data, no `node_modules`, no datasets) plus its SHA-256 checksum. Both go in the read-only internal release folder.
- Run a **20-post pilot** in one approved group, with a peer comparison against Facebook, before tagging `v1.0.0` for real collection.
- Do not change extension versions during a run. If a fix is unavoidable, export a checkpoint first. The run manifest records every version used.

---

## Documentation

- [`docs/operator-guide.md`](docs/operator-guide.md): installing, starting a run, capture and skip rules, checkpoints, finalising, exporting, recovery.
- [`docs/developer-guide.md`](docs/developer-guide.md): parser strategies, adding fixtures, diagnosing Facebook layout changes, schema migrations.

---

## Status

| Milestone | Scope | Status |
| --- | --- | --- |
| M1 | Skeleton, guardrails, Self Test | |
| M2 | Storage and run lifecycle | |
| M3 | Detection and extraction | |
| M4 | Capture workflow | |
| M5 | Page overlay | |
| M6 | QA and export | |
| M7 | Node validator and merge tool | |
| M8 | Documentation | |
| M9 | 20-post pilot | |
| M10 | v1.0.0 release | |

