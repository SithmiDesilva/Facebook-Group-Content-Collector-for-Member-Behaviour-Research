# Operator guide

## Before collection

Use the extension only in a group you are authorised to review. Confirm the group rules, administrator permission where needed, your organisation's legal/privacy requirements, and current platform policy. If Facebook rate-limits you or shows a challenge, **stop**. Never try to get around it.

Each group has one primary collector. Before starting, the assignment register records the group code, collector ID, target (default `150`), agreed post order, extension version, validator and Drive destination. If a group must be split between collectors, agree non-overlapping date windows in advance.

## Install and self-test

1. Unzip the approved release to a stable folder. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select the folder containing `manifest.json`.
2. Check that the version matches the release register, then pin the extension.
3. Open the group manually and click the toolbar icon. The panel opens only on `facebook.com/groups/…` pages.
4. Press **Self Test**. It checks the extension and schema versions, IndexedDB open/write/read/delete, Chrome storage, permissions, ZIP export, and communication with the page. It only reads the page that is already loaded.
5. If Self Test fails or the **Parser** badge stays at "no posts" on a group feed, do not collect. Export a checkpoint (if a run exists) and contact the maintainer.

## Start a run

1. Open the group yourself and choose the agreed post order in Facebook. Do not search within the group.
2. In **New Run**, enter the internal group code, your collector code (for example `TM03`; email addresses are refused) and the post-order label exactly as Facebook shows it. Set the **Target** with the − / + buttons (Shift+click steps by 10) or type any number from 1 to 10,000. The default is 150.
3. Start from the agreed top of the feed. The first post you process is recorded as the start marker.

## Changing the target during a run

The **Target** row under the progress bar works the same way as in New Run: − / + (Shift for ±10) or type a number. Then press **Set target** or Enter.

- **Increase** it to keep collecting after the current target is reached.
- **Reduce** it to finish earlier. It cannot go below the posts already captured; correct surplus captures to SKIPPED first.
- Once captured posts equal the target and nothing is in NEEDS REVIEW, **FINALISE RUN** is allowed.

Every change is recorded in `run_manifest.json` (`target_history`), in the audit log, and as a QA warning. Validators can see it, so agree changes with the research lead and keep targets consistent across groups that will be compared. The target is locked once a run is finalised.

## Process every post, in order

Every post you encounter must end up CAPTURED, SKIPPED (with a reason) or NEEDS REVIEW. Ignoring a post silently is not allowed.

1. **Bring the next post into view** by scrolling yourself. The panel follows the post crossing the upper third of the window (outlined on the page). You can also pick a post in **Detected post**. A post opened in a dialog/permalink takes priority over the feed behind it.
2. **Decide whether it is substantive** using the rules in the guide (§2.4). If it is not, choose a **Skip reason** and press **SKIP**. `OTHER` requires a note.
3. **For a substantive post:** click Facebook's "See more" yourself, open the post if needed, choose an all-comments sort if Facebook offers one, and expand comments/replies as far as practical.
4. **Check the completeness panel:** URL, text length, visible time, links, reported vs captured comments and replies, remaining collapsed controls, the post-body "See more", the comment sort, and warnings. ✓ means fine, ! means check, ✕ means critical.
5. Press **CAPTURE**. The record is saved immediately and the on-page badge changes to `CAPTURED #nnn`.

Shortcuts: Alt+Shift+C capture, Alt+Shift+S skip, Alt+Shift+R needs review. Change them at `chrome://extensions/shortcuts` if they clash with other shortcuts.

### Critical warnings

Some problems block a clean capture. One is a post-body "See more" that is still unexpanded (the text may be truncated). Another is a post with no detectable URL/ID. Fix the problem on the page first (for example, click See more). If you cannot, enter an **override note** explaining why the capture is acceptable. The note is stored with the record, listed in README.txt, and checked by QA. A capture with an unresolved critical warning fails final QA.

### Large or partial threads

Load as much as is practical, then tick **Mark thread partial / platform stopped loading** and add a note (for example "platform would not load further comments"). Threads with remaining collapsed controls, or with fewer comments loaded than Facebook reports, are flagged partial automatically. Never describe a partial or "Most relevant" thread as complete.

### Duplicates

A post already in the ledger cannot be recorded again: the panel shows **Duplicate blocked**, the DUPLICATES BLOCKED counter goes up, and no new encounter is created. To improve a capture, use **RECAPTURE CURRENT**. To change a decision, use **Correct…** in the ledger. If a post has no URL/ID, duplicate checks fall back to the post text: identical text cannot be captured twice, but you can skip it as `DUPLICATE_OR_REPOST`.

## Undo, recapture and corrections

- **UNDO LAST** reverts only the most recent status action. A fresh action becomes NEEDS REVIEW; a revision restores the previous version. History is never erased.
- **RECAPTURE CURRENT** creates a linked revision of the matching captured post. It keeps the same sample number, and the original stays in the dataset.
- **Correct…** (on any ledger entry) handles older mistakes, such as a substantive post skipped by mistake. Choose the new status and give a reason; the correction is a linked revision with an audit-log entry. To correct to CAPTURED, reopen the post and have it selected so fresh content is captured. Sample numbers always follow encounter order, so the final sample is still exactly 1–target.
- Resolve every NEEDS REVIEW item before finalising: act on the same post again (CAPTURE or SKIP), or use **Correct…**.

## Checkpoints and recovery

Every action is committed to IndexedDB immediately; there is no Save button. Every 25 captures, and when the target is reached, a banner offers a checkpoint export. **EXPORT CHECKPOINT** works at any time and produces `…_CHECKPOINT_nnn.zip`. A checkpoint is a recovery copy, not a submission, and may show QA errors mid-run.

After a browser restart the panel restores the active run and shows the last captured and last processed post. Confirm your position in the Facebook feed before continuing. If the counters look wrong after a restart, stop, run **RUN QA**, and restore from the latest checkpoint if needed.

To update the extension mid-run: export a checkpoint, replace the folder, click Reload in `chrome://extensions`, refresh the Facebook tab, then run Self Test. The panel records the version change in the run manifest.

## Finalise and upload

1. **RUN QA** lists errors and warnings in the panel.
2. **FINALISE RUN** refuses unless the current captured posts exactly equal the run's target (sample 1–target), no NEEDS REVIEW items, no unresolved critical warnings, every skip has a reason, and the privacy checks pass. When everything passes, it downloads `TILLIT_FB_<group>_<collector>_<YYYYMMDD>_v<version>.zip`.
3. Upload that ZIP **unchanged** to `01_INCOMING/<group code>/` on the Shared Drive. Paste the link into the Collection Register and set QA status to IN REVIEW.
4. Keep local data until the validator marks PASS, then follow the retention policy.

Package contents: `run_manifest.json`, `dataset.jsonl`, `posts.csv`, `comments.csv`, `ledger.csv`, `qa_report.json`, `audit_log.jsonl`, `analysis_dataset.json`, `checksums.sha256` and `README.txt` (which lists known exceptions).

**For analysis (including AI analysis) use `analysis_dataset.json`.** It is one JSON document per group. `completeness.ready_for_analysis` is `true` only for a final package that passed QA with exactly the target number of posts and no unresolved critical warnings; otherwise `not_ready_reasons` explains why. It also contains the sampling ledger and the captured posts with comment threads nested under each post. The validator rebuilds this file from `dataset.jsonl` and rejects the package if the two differ. After merging, `04_MASTER/analysis/<group>__<run>.json` holds each group's file and `master_analysis.json` holds all groups together.

## Validator checklist (second team member)

1. `node tools/validate-export.mjs <package.zip>`: checks checksums, schema, counts, sequences, skip reasons, duplicates, critical warnings and privacy independently of the extension.
2. Audit 15 random captured posts, plus every partial-thread or warning record, against Facebook: post text, links, visible time, comment/reply structure and completeness flags.
3. Audit 10 skipped entries. Check the `skip_reason_distribution` and `skip_rate` in `qa_report.json` for signs of biased skipping.
4. Confirm that no member identity appears in the export.
5. Record PASS / MINOR ISSUE / FAIL per item. Only after PASS, copy the ZIP to `02_VALIDATED/<group code>/` and update the register.

Merging (maintainer): `node tools/merge-runs.mjs --input <02_VALIDATED copy> --output <master> --fail-on-critical-warning`. Any package that is not a passing final run is rejected; the reasons are written to `merge_report.json` and no master files are produced. The same discussion text appearing in several groups is flagged (`cross_group_duplicate`), never deleted.

## Troubleshooting

| Problem | Action |
| --- | --- |
| Parser badge says "no posts" after a Facebook update | Stop, export a checkpoint, report the layout to the maintainer. |
| Wrong post highlighted | Choose the right post in **Detected post** before acting. |
| "Selected post is no longer present" | Scroll it back into view (Facebook unloads off-screen posts), then act again. |
| Comments only in "Most relevant" | Try to switch the sort manually. If you can't, capture; the sort warning is recorded. |
| Substantive post skipped by mistake | **Correct…** the ledger entry with a reason before finalising. |
| Rate limit / challenge | Stop. Do not attempt to evade it. |
