# TilliT Facebook Group Research Collector

Human-operated Chrome Manifest V3 extension for authorised researchers. Work through a Facebook group in the agreed order and explicitly mark every encountered post **CAPTURE**, **SKIP** (with a reason), or **NEEDS REVIEW**. Each run captures a set number of substantive posts: 150 by default, adjustable per run (1–10,000) with the − / + target control. Skipped and review items stay in the audit ledger.

Current version: `1.0.0` (schema `1.0.0`).

> **Boundary.** This is not a scraper. The extension never scrolls, navigates, clicks "See more"/comments/replies/filters, calls undocumented Facebook endpoints, reads Facebook cookies/storage/network traffic, or works around rate limits. It reads only what the operator has already loaded on the page, and only when the operator presses a button or shortcut. Confirm group rules, organisational legal/privacy approval and any administrator permission before use.

## Project layout

```
manifest.json            MV3 manifest (storage, sidePanel, downloads; host access limited to www.facebook.com)
service-worker.js        Enables the side panel only on facebook.com/groups/ tabs; relays keyboard shortcuts
content/detector.js      Finds visible post containers (feed unit / article / dialog strategies) and the post in view
content/extractor.js     Facebook DOM parser: the only file that knows Facebook markup
content/overlay.js       Shadow-DOM status badges + MutationObserver refresh (never interacts with the page)
content/content.css      Styles for the overlay host only
sidepanel/               Collector UI
lib/schema.js            Run/record schema, privacy whitelist, redaction, critical-warning overrides
lib/storage.js           IndexedDB ledger: actions, duplicates, undo, recapture, corrections, audit log
lib/qa.js                QA engine shared by the panel and the CLI tools
lib/export.js, zip.js    Package builder (JSONL/CSV/manifest/QA/checksums/README → ZIP)
lib/normalize.js, hash.js, pseudonym.js
tools/validate-export.mjs  Standalone package validator
tools/merge-runs.mjs       Combines validated runs into the master dataset
tools/build-release.mjs    Release ZIP + SHA-256
tests/                   Node tests, jsdom harness and sanitised HTML fixtures
docs/                    operator-guide.md, developer-guide.md
```

## Developer setup

- Current Google Chrome (minimum 114).
- Node.js 20 or later for tests and the offline tools. `npm install` installs the only dependency: `jsdom`, a dev-only dependency used by the parser tests. It is never shipped in the extension.

```sh
npm install
npm test                      # unit, parser-fixture, overlay, side-panel end-to-end and tool tests
npm run validate:fixture      # sanity-check the validator
npm run validate -- path/to/TILLIT_FB_....zip
npm run merge:runs -- --input ./validated-runs --output ./master-output --fail-on-critical-warning
npm run release               # dist/tillit-fb-research-collector-v<version>.zip + .sha256
```

The extension has no runtime network services, analytics, remote scripts or third-party runtime code. Research data stays in extension-origin IndexedDB. Chrome local storage holds only the active-run pointer.

## Load unpacked

1. Unzip the approved release into a stable folder (not a Downloads folder that gets cleaned).
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`.
3. Check that the name and version `1.0.0` match the release register. Pin the extension.
4. Open a Facebook group you are authorised to review, click the toolbar icon to open the side panel, and run **Self Test**.

The panel is available only on `facebook.com/groups/…` tabs. Nothing is collected until the operator presses CAPTURE, SKIP or NEEDS REVIEW.

## Releases and versioning

1. Bump `version` in `manifest.json`, `package.json` and the "Current version" line above. All three must match; the release tool refuses to build otherwise.
2. Run `npm test`, then `npm run release`. Publish the ZIP and its `.sha256` in the read-only internal release folder with a change note that says whether in-progress runs may continue.
3. Collectors do not switch versions mid-run unless a blocking defect requires it. If the extension is updated during a run, the panel records both versions in the run manifest (`extension_versions_used`) and in the audit log.

## Data and privacy

The standard export (`anonymisation_mode: no-author-export`) contains no author names, profile URLs/images or user IDs: the parser never reads them into a record. Emails, phone numbers and Facebook profile links that members type into discussion text are replaced with placeholders, and QA fails if any remain. Discussion text can still identify people indirectly, so apply your organisation's privacy and retention rules. The optional pseudonymous-participant mode exists only as a disabled stub (`lib/pseudonym.js`).

Parser strategies are covered by sanitised fixtures. They are **not** proof of compatibility with the live Facebook layout: verify every layout in the 20-post pilot before starting 150-post runs.

See the [operator guide](docs/operator-guide.md) and the [developer guide](docs/developer-guide.md).
