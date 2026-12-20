# Developer guide

## Architecture and permissions

Chrome 114+, Manifest V3. Permissions: `storage`, `sidePanel`, `downloads`. Host access and the static content script are limited to `https://www.facebook.com/*`. No `cookies`, `webRequest`, `debugger`, `tabs`, `<all_urls>`, remote code, `eval` or telemetry.

| Component | Responsibility |
| --- | --- |
| `service-worker.js` | Disables the panel globally; enables it per tab while the tab shows `facebook.com/groups/`; disables it again when the tab leaves (`tabs.onUpdated`, which reveals URLs only for Facebook tabs); relays `commands`. |
| `content/detector.js` | Candidate discovery, dialog preference, focus ("post in view"). |
| `content/extractor.js` | All Facebook markup knowledge. Pure DOM reads. |
| `content/overlay.js` | Closed Shadow-DOM badges and focus outline. A MutationObserver (debounced) and scroll/popstate listeners **only** re-run detection and repost page state. |
| `sidepanel/` | UI; drives storage and asks the content script to extract the selected post. |
| `lib/storage.js` | IndexedDB stores `runs`, `records`, `audit`. Every action is a single read-write transaction. |
| `lib/qa.js` | One QA engine for the panel, the validator and the merge tool. |

Content-script messages: `TILLIT_PAGE_CHANGED` (page → worker/panel; the panel ignores tabs other than the active one), `TILLIT_GET_PAGE_STATE`, `TILLIT_EXTRACT_POST`, `TILLIT_SET_BADGES` (panel → page).

## Parser strategies

Every critical field has a primary strategy and a fallback. Each successful strategy is recorded in `parser_strategies`, and QA lists all strategies used in a run. When no strategy is confident, the field is `null`/empty and a warning is added; nothing is guessed.

| Field | Primary | Fallback(s) |
| --- | --- | --- |
| Post container | `[role=article]` not nested in another candidate | `[aria-posinset]` feed unit; `[role=dialog]`. Wrappers give way to an article inside them; when a dialog contains a post, only dialog candidates count. Containers whose only post links carry `comment_id` are comments, not posts. |
| Source URL / post ID | Post link (`/groups/*/posts/`, `/permalink/`, `story_fbid`) without `comment_id` | Comment link with `comment_id` stripped; page URL on a permalink page. Otherwise `null` plus a **critical** warning. |
| Post text | `[data-ad-preview=message]` / `[data-ad-comet-preview=message]` belonging to the post (not inside a comment) | none: an empty body is reported, never inferred |
| Visible time | `<time>` | Text or `aria-label` of the permalink anchor when it looks like a timestamp |
| Comments | Nested `[role=article]` in document order | Text from a message container, else `[dir=auto]` blocks outside links (author names sit inside profile links and are never read) |
| Depth / parent | Max(nested-article depth, list-item depth − 1) | Parent = last comment at depth − 1 in document order; a missing parent gives a warning |
| Reported count | A post-level element whose whole text is `N comments` (`1.2K` → approximate, with a warning) | `null` |
| Collapsed controls | Buttons labelled "See more" (post body vs comment), "View more comments", "View all N replies", "N replies", … | — |
| Comment sort | Buttons labelled Most relevant / Newest / All comments / Top comments / Oldest | `null`; relevance sorts produce a warning |

Critical warnings (`critical_warnings`) gate only CAPTURED/RECAPTURED records. They are: the post-body "See more" not expanded, and no source URL/ID. The collector can resolve them on the page or override them with a note, which moves them to `warning_overrides`. For skips and reviews they are stored as plain warnings.

### Diagnosing a Facebook layout change

1. In an approved group, open DevTools on the failing post. Copy the smallest subtree that reproduces the issue.
2. Sanitise it: replace every name, profile/user ID, photo URL and real discussion text with synthetic values. Remove obfuscated class names (the parser doesn't use them).
3. Add it to `tests/fixtures/layouts/` (`data-top`/`data-height` attributes control the jsdom layout shim) and add a failing test in `tests/unit/parser.test.mjs`.
4. Change `content/extractor.js` (or `detector.js`) by adding a strategy rather than replacing one, and record the new strategy name. Run `npm test`.
5. Release a new version (see README) and tell collectors whether running runs may continue.

A fixture shows that the parser handles that structure. It does not prove the live layout matches: verify against the live page during the pilot.

## Schema 1.0.0

**Run manifest:** `schema_version`, `extension_version` (at start), `extension_versions_used[]`, `run_id`, `group_code`, `group_url`, `collector_id`, `target_count` (default 150, 1–10,000, adjustable before finalisation), `target_history[] {from, to, changed_at, note}`, `post_order_label`, `started_at`, `first_encounter_url`, `first_encountered_at`, `completed_at`, `encounter_count`, `captured_count`, `skipped_count`, `review_count`, `duplicate_count` (blocked attempts), `partial_thread_count`, `warnings_summary` (unresolved critical warnings). Exported manifests add `export_type` (`CHECKPOINT` | `FINAL`).

**Record (one per encounter or revision):** `record_id`, `run_id`, `group_code`, `collector_id`, `extension_version`, `encounter_sequence`, `sample_sequence` (captured only; always 1..n in encounter order), `status`, `skip_reason {code, note}`, `source_url`, `source_warning`, `post_id`, `post_time_visible`, `post_text`, `media_only`, `outbound_links[]`, `reported_comment_count`, `captured_top_level_comments`, `captured_replies` (both derived from `comments`), `comments[] {comment_id, parent_comment_id, depth, text, reaction_count, unavailable}`, `collapsed_controls_detected`, `body_see_more_detected`, `detected_comment_sort`, `partial_thread`, `warnings[]`, `critical_warnings[]`, `warning_overrides[] {warning, note, overridden_at}`, `redactions_applied`, `parser_strategies[]`, `content_hash`, `captured_at`, `revision_of`, `is_current`, `correction_note` (corrections only), `anonymisation_mode`.

**Revisions:** a resolved review, a recapture or a correction is a new record with `revision_of` pointing at its predecessor and the same `encounter_sequence`. Only `is_current` records count. Undo restores the predecessor.

**Duplicates:** checked against current records by post ID, then by canonical URL (keeping `story_fbid`/`id`), then, only when neither exists, by `content_hash`. A stable-reference match is blocked whatever the requested status; a hash-only match blocks CAPTURE only.

**Privacy:** `createRecord` whitelists fields, so author-like properties from the page cannot be persisted. It also redacts emails, phone numbers and profile links in post and comment text. QA fails on identity-like keys and on emails/profile links in any exported string.

**Analysis dataset (`lib/analysis.js`, format `tillit-analysis-dataset` 1.0.0):** derived purely from the run manifest, the current records and QA, so it can be rebuilt and compared byte for byte (the validator and the merge tool both do this). It contains `run`, `completeness` (`ready_for_analysis`, `not_ready_reasons`, counts, QA errors/warnings), `sampling.ledger` (every current encounter with status and skip reason), `data_notes` (how to interpret the flags), and `posts[]` (current captured posts in sample order, each with `thread`, `quality` and `comments[]` nested as `replies[]` trees). Any field added to it must come from the canonical record.

**Changing the schema:** bump `SCHEMA_VERSION` in `lib/schema.js` only with a tested migration. The validator and merge tool reject unknown schema versions.

## Testing

`npm test` runs:

- `parser.test.mjs`: real content scripts in jsdom against `tests/fixtures/layouts/*.html` (text post with See more, list-nested replies, deleted comment, reactions, relevance sort, partial thread, media-first post, permalink.php link share, avatar, dialog/modal post, page-permalink source, missing source).
- `overlay.test.mjs`: MutationObserver refresh after DOM/SPA changes, message handlers, and an assertion that no click/scroll ever happens.
- `sidepanel.test.mjs`: end to end. The real panel module plus the real content scripts and in-memory IndexedDB, covering a new run, a critical-warning override, duplicate blocking, skip reasons, checkpoint export, QA, finalise refusal, ledger correction and shortcuts.
- `storage.test.mjs`: duplicates, review resolution ordering, undo, recapture, corrections, hash fallback, overrides, version tracking, target cap, finalised lock, recovery.
- `qa`, `schema`, `normalize`, `export`, `tools`: QA rules, redaction, packaging/round-trip, tamper detection, deterministic merge, merge rejection report, release build.

**Manual Chrome checks for each release:** load unpacked; Self Test; confirm the panel is unavailable outside groups; capture/skip/review/duplicate/undo/recapture/correct on the pilot posts; close Chrome halfway and confirm the run resumes intact; export a checkpoint; delete the local run and validate the exported ZIP with the CLI.
