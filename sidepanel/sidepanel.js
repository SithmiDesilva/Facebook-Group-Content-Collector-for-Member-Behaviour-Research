import { buildRunPackage, packageFilename } from "../lib/export.js";
import {
  CHECKPOINT_INTERVAL, DEFAULT_TARGET_COUNT, MAX_TARGET_COUNT, MIN_TARGET_COUNT, SCHEMA_VERSION, SKIP_REASONS, createRun,
  validateTargetCount
} from "../lib/schema.js";
import {
  appendAction, correctRecord, createRun as persistRun, getActiveRun, listAudit, listRecords, listRuns, logAudit,
  noteExtensionVersion, recapture, runSelfTest, setActiveRun, setTargetCount, undoLastAction, updateRun
} from "../lib/storage.js";
import { runQA } from "../lib/qa.js";
import { createZip, readStoredZip } from "../lib/zip.js";

const $ = (selector) => document.querySelector(selector);
const GROUP_URL = /^https:\/\/(www\.)?facebook\.com\/groups\//;
const CAPTURE_STATUSES = ["CAPTURED", "RECAPTURED"];
const SKIP_LABELS = {
  ADMIN_HOUSEKEEPING: "Admin housekeeping",
  SPAM_OR_SCAM: "Spam or scam",
  DUPLICATE_OR_REPOST: "Duplicate or repost",
  OFF_TOPIC: "Off topic",
  NO_SUBSTANTIVE_CONTENT: "No substantive content",
  INACCESSIBLE_OR_DELETED: "Inaccessible or deleted",
  OTHER: "Other (requires note)"
};
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

const ui = {
  status: $("#status"),
  version: $("#version"),
  parserHealth: $("#parser-health"),
  newRun: $("#new-run"),
  runForm: $("#new-run-form"),
  runSelect: $("#run-select"),
  runSummary: $("#run-summary"),
  progress: $("#progress"),
  progressPercent: $("#progress-percent"),
  newTarget: $("#target-count"),
  runTargetForm: $("#run-target-form"),
  runTarget: $("#run-target"),
  saveTarget: $("#save-target"),
  captured: $("#captured-count"),
  encountered: $("#encountered-count"),
  skipped: $("#skipped-count"),
  review: $("#review-count"),
  duplicates: $("#duplicate-count"),
  critical: $("#critical-count"),
  warnings: $("#warning-count"),
  partial: $("#partial-count"),
  lastProcessed: $("#last-processed"),
  pageState: $("#page-state"),
  postSelect: $("#post-select"),
  completeness: $("#completeness"),
  overrideLabel: $("#override-label"),
  overrideNote: $("#override-note"),
  skipReason: $("#skip-reason"),
  skipNote: $("#skip-note"),
  skipNoteLabel: $("#skip-note-label"),
  partialThread: $("#partial-thread"),
  partialNote: $("#partial-note"),
  partialNoteLabel: $("#partial-note-label"),
  checkpointButton: $("#checkpoint"),
  checkpointBanner: $("#checkpoint-banner"),
  checkpointText: $("#checkpoint-text"),
  qaOutput: $("#qa-output"),
  qaHeading: $("#qa-heading"),
  qaList: $("#qa-list"),
  correctionForm: $("#correction-form"),
  correctionTarget: $("#correction-target"),
  correctionStatus: $("#correction-status"),
  correctionReasonLabel: $("#correction-reason-label"),
  correctionSkipReason: $("#correction-skip-reason"),
  correctionNote: $("#correction-note"),
  ledger: $("#ledger")
};

let run = null;
let records = [];
let audit = [];
let page = null;
let activeTabId = null;
let manualCandidate = "";
let correctionRecordId = null;
let actionInProgress = false;

ui.version.textContent = `Extension v${EXTENSION_VERSION} · Schema ${SCHEMA_VERSION}`;
for (const select of document.querySelectorAll(".skip-reason-select")) {
  select.append(new Option("Select a reason…", ""));
  for (const code of SKIP_REASONS) select.append(new Option(SKIP_LABELS[code] || code, code));
}
ui.skipReason.addEventListener("change", () => {
  ui.skipNoteLabel.hidden = ui.skipReason.value !== "OTHER";
});
ui.partialThread.addEventListener("change", () => {
  ui.partialNoteLabel.hidden = !ui.partialThread.checked;
});
ui.correctionStatus.addEventListener("change", () => {
  ui.correctionReasonLabel.hidden = ui.correctionStatus.value !== "SKIPPED";
});

// − / + buttons step the linked number input by 1 (Shift: 10), clamped to the input's min/max; typing also works.
for (const button of document.querySelectorAll(".step")) {
  button.addEventListener("click", (event) => {
    const input = document.getElementById(button.dataset.target);
    const step = Number(button.dataset.step) * (event.shiftKey ? 10 : 1);
    const current = Number.parseInt(input.value, 10);
    const base = Number.isInteger(current) ? current : Number(input.min) || MIN_TARGET_COUNT;
    input.value = String(Math.min(Number(input.max) || MAX_TARGET_COUNT, Math.max(Number(input.min) || MIN_TARGET_COUNT, base + step)));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
ui.runTarget.addEventListener("input", renderTargetControl);
ui.runTargetForm.addEventListener("submit", (event) => {
  event.preventDefault();
  saveRunTarget();
});

ui.runForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    if (!page?.supported || !GROUP_URL.test(page.group_url || "")) {
      throw new Error("Open the assigned Facebook group page before starting a run.");
    }
    const newRun = createRun({
      groupCode: $("#group-code").value,
      groupUrl: groupRootUrl(page.group_url),
      collectorId: $("#collector-id").value,
      sortLabel: $("#sort-label").value,
      targetCount: ui.newTarget.value
    });
    await persistRun(newRun);
    await refreshRunList();
    await refreshRun();
    ui.newRun.open = false;
    setStatus(`Started ${newRun.run_id}. Begin at the agreed top of the feed; the first encounter is recorded as the start marker.`);
  } catch (error) {
    setStatus(error.message, true);
  }
});

ui.runSelect.addEventListener("change", async () => {
  try {
    await setActiveRun(ui.runSelect.value);
    await refreshRun();
    setStatus(run ? `Resumed ${run.run_id}. Confirm the Facebook feed position before continuing.` : "No run selected.");
  } catch (error) {
    setStatus(error.message, true);
  }
});

ui.postSelect.addEventListener("change", () => {
  manualCandidate = ui.postSelect.value;
  renderCompleteness();
  updatePageBadges();
});
$("#refresh-page").addEventListener("click", refreshPage);
$("#capture").addEventListener("click", () => performAction("CAPTURED"));
$("#skip").addEventListener("click", () => performAction("SKIPPED"));
$("#review").addEventListener("click", () => performAction("NEEDS_REVIEW"));
$("#recapture").addEventListener("click", performRecapture);
$("#undo").addEventListener("click", performUndo);
ui.checkpointButton.addEventListener("click", () => exportCurrentRun(Boolean(run?.completed_at)).catch((error) => setStatus(error.message, true)));
$("#checkpoint-now").addEventListener("click", () => {
  ui.checkpointBanner.hidden = true;
  exportCurrentRun(false).catch((error) => setStatus(error.message, true));
});
$("#checkpoint-dismiss").addEventListener("click", () => { ui.checkpointBanner.hidden = true; });
$("#run-qa").addEventListener("click", performQA);
$("#finalise").addEventListener("click", finaliseRun);
$("#self-test").addEventListener("click", selfTest);
$("#correction-cancel").addEventListener("click", closeCorrection);
ui.correctionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  performCorrection();
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "TILLIT_PAGE_CHANGED") {
    // Only the tab the collector is looking at drives the panel; background Facebook tabs are ignored.
    if (sender.tab?.id !== undefined && sender.tab.id === activeTabId) {
      page = message.payload;
      renderPage();
    }
  }
  if (message?.type === "TILLIT_SHORTCUT") {
    const button = {
      "capture-current": $("#capture"),
      "skip-current": $("#skip"),
      "review-current": $("#review")
    }[message.command];
    button?.click();
  }
});
chrome.tabs.onActivated.addListener(() => refreshPage({ quiet: true }));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === activeTabId && changeInfo.status === "complete") refreshPage({ quiet: true });
});

async function refreshRunList() {
  const runs = (await listRuns()).filter((item) => !item.self_test)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  let active = await getActiveRun();
  if (!active && runs[0]) {
    await setActiveRun(runs[0].run_id);
    active = runs[0];
  }
  ui.runSelect.replaceChildren();
  if (!runs.length) ui.runSelect.append(new Option("No runs yet — start a new run", ""));
  for (const item of runs) {
    ui.runSelect.append(new Option(
      `${item.group_code} · ${item.collector_id} · ${item.completed_at ? "FINAL" : `${item.captured_count}/${item.target_count}`} · ${item.run_id}`,
      item.run_id
    ));
  }
  if (active) ui.runSelect.value = active.run_id;
  ui.newRun.open = !runs.length;
}

async function refreshRun() {
  run = await getActiveRun();
  if (!run) {
    records = [];
    audit = [];
    renderRun();
    return;
  }
  if (!run.completed_at) {
    const noted = await noteExtensionVersion(run.run_id, EXTENSION_VERSION);
    if (noted.changed) {
      run = noted.run;
      setStatus(`Extension updated to v${EXTENSION_VERSION} during this run; both versions are recorded in the run manifest.`, true);
    }
  }
  [records, audit] = await Promise.all([listRecords(run.run_id), listAudit(run.run_id)]);
  records.sort((a, b) => a.encounter_sequence - b.encounter_sequence ||
    a.captured_at.localeCompare(b.captured_at) || a.record_id.localeCompare(b.record_id));
  audit.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  renderRun();
  updatePageBadges();
}

function currentRecords() {
  return records.filter((record) => record.is_current !== false);
}

function renderRun() {
  const current = currentRecords();
  const capturedRecords = current.filter((record) => CAPTURE_STATUSES.includes(record.status));
  const target = run?.target_count || DEFAULT_TARGET_COUNT;
  ui.captured.textContent = `${capturedRecords.length} / ${target}`;
  ui.progress.max = target;
  ui.progress.value = Math.min(capturedRecords.length, target);
  ui.progressPercent.textContent = `${Math.min(100, (capturedRecords.length / target) * 100).toFixed(1)}%`;
  // Keep a value the collector is still editing; otherwise show the saved target.
  if (document.activeElement !== ui.runTarget && ui.saveTarget.disabled) ui.runTarget.value = String(target);
  ui.runTarget.min = String(Math.max(MIN_TARGET_COUNT, capturedRecords.length));
  ui.encountered.textContent = String(run?.encounter_count || 0);
  ui.skipped.textContent = String(current.filter((record) => record.status === "SKIPPED").length);
  ui.review.textContent = String(current.filter((record) => record.status === "NEEDS_REVIEW").length);
  ui.duplicates.textContent = String(run?.duplicate_count || 0);
  ui.critical.textContent = String(current.reduce((count, record) => count + record.critical_warnings.length, 0));
  ui.warnings.textContent = String(current.filter((record) => record.warnings.length).length);
  ui.partial.textContent = String(capturedRecords.filter((record) => record.partial_thread).length);
  ui.runSummary.textContent = run
    ? `${run.group_code} · ${run.collector_id} · Target ${run.target_count} · Order: ${run.post_order_label}${run.completed_at ? ` · Finalised ${new Date(run.completed_at).toLocaleString()}` : ""}`
    : "No run selected. Open the assigned group and start a new run.";
  const lastCaptured = [...capturedRecords].sort((a, b) => b.sample_sequence - a.sample_sequence)[0];
  const lastProcessed = [...current].sort((a, b) => b.captured_at.localeCompare(a.captured_at))[0];
  ui.lastProcessed.textContent = [
    `Last captured: ${lastCaptured ? `#${lastCaptured.sample_sequence} · ${lastCaptured.source_url || "no permalink"}` : "none"}`,
    `Last processed: ${lastProcessed ? `encounter ${lastProcessed.encounter_sequence} · ${lastProcessed.status} · ${lastProcessed.source_url || "no permalink"}` : "none"}`
  ].join("\n");
  renderLedger(current);
  const finalised = Boolean(run?.completed_at);
  const disabled = !run || finalised || actionInProgress;
  for (const selector of ["#capture", "#skip", "#review", "#recapture", "#undo", "#finalise"]) $(selector).disabled = disabled;
  $("#run-qa").disabled = !run;
  ui.checkpointButton.disabled = !run || actionInProgress;
  ui.checkpointButton.textContent = finalised ? "RE-EXPORT FINAL" : "EXPORT CHECKPOINT";
  for (const control of ui.runTargetForm.querySelectorAll("input, .step")) control.disabled = disabled;
  renderTargetControl();
}

function renderTargetControl() {
  const editable = Boolean(run) && !run.completed_at && !actionInProgress;
  ui.saveTarget.disabled = !editable || String(ui.runTarget.value).trim() === String(run.target_count);
}

function saveRunTarget() {
  return withAction(async () => {
    const target = validateTargetCount(ui.runTarget.value);
    const result = await setTargetCount(run.run_id, target);
    ui.saveTarget.disabled = true;
    await refreshRunList();
    await refreshRun();
    if (!result.changed) {
      setStatus(`Target is already ${target}.`);
      return;
    }
    const previous = result.run.target_history.at(-1).from;
    setStatus(result.run.captured_count >= target
      ? `Target changed ${previous} → ${target}. The target is reached: resolve reviews, then FINALISE RUN.`
      : `Target changed ${previous} → ${target} (recorded in the audit log). ${target - result.run.captured_count} more post(s) to capture.`);
  });
}

function renderLedger(current) {
  ui.ledger.replaceChildren();
  for (const record of [...current].reverse().slice(0, 50)) {
    const item = document.createElement("li");
    item.dataset.status = record.status;
    const summary = document.createElement("span");
    summary.textContent = `#${record.encounter_sequence} ${record.status}${record.sample_sequence ? ` · sample ${record.sample_sequence}` : ""}${record.revision_of ? " · revised" : ""}`;
    const details = document.createElement("small");
    details.textContent = record.skip_reason
      ? `${record.skip_reason.code}${record.skip_reason.note ? `: ${record.skip_reason.note}` : ""}`
      : record.correction_note ? `Corrected: ${record.correction_note}`
      : record.source_url || record.warnings[0] || "No permalink";
    item.append(summary, details);
    if (run && !run.completed_at) {
      const correct = document.createElement("button");
      correct.type = "button";
      correct.className = "link-button";
      correct.textContent = "Correct…";
      correct.addEventListener("click", () => openCorrection(record));
      item.append(correct);
    }
    ui.ledger.append(item);
  }
}

function renderPage() {
  const supported = Boolean(page?.supported) && GROUP_URL.test(page?.group_url || "");
  const posts = supported ? page.posts || [] : [];
  ui.pageState.textContent = !page
    ? "No Facebook group page detected in the active tab."
    : supported
      ? `${page.group_name || "Facebook group"} · ${posts.length} visible candidate(s)${posts.some((post) => post.in_dialog) ? " in an open post dialog" : ""}. The extension never scrolls or expands content.`
      : "This is not a supported Facebook group page.";
  if (manualCandidate && !posts.some((post) => post.candidate_id === manualCandidate)) manualCandidate = "";
  ui.postSelect.replaceChildren(new Option("Auto: post in view (highlighted on page)", ""));
  for (const post of posts) {
    ui.postSelect.append(new Option(
      `${post.focused ? "▶ " : ""}Candidate ${post.index + 1} · ${post.source_url ? shortUrl(post.source_url) : "permalink not detected"} · ${post.post_text_length} chars`,
      post.candidate_id
    ));
  }
  ui.postSelect.value = manualCandidate;
  renderCompleteness();
  if (!run && supported) $("#group-code").value ||= groupCodeFromUrl(page.group_url);
}

function selectedPreview() {
  const posts = page?.supported ? page.posts || [] : [];
  if (manualCandidate) return posts.find((post) => post.candidate_id === manualCandidate) || null;
  return posts.find((post) => post.focused) || (posts.length === 1 ? posts[0] : null);
}

function recordForPreview(post) {
  if (!post) return null;
  return currentRecords().find((record) =>
    (post.post_id && record.post_id === post.post_id) || (post.source_url && record.source_url === post.source_url)
  ) || null;
}

function renderCompleteness() {
  const post = selectedPreview();
  ui.completeness.replaceChildren();
  renderParserHealth(post);
  if (!post) {
    ui.completeness.append(line("No post selected. Bring the next post into view.", "muted"));
    ui.overrideLabel.hidden = true;
    return;
  }
  const existing = recordForPreview(post);
  const reported = post.reported_comment_count;
  const loaded = post.captured_top_level_comments + post.captured_replies;
  const rows = [
    existing ? [`Already in ledger: ${existing.status}${existing.sample_sequence ? ` #${existing.sample_sequence}` : ""} (encounter ${existing.encounter_sequence})`, existing.status === "NEEDS_REVIEW" ? "warn" : "info"] : null,
    [`Post URL: ${post.source_url ? "detected" : "NOT detected"}`, post.source_url ? "ok" : "bad"],
    [`Post text: ${post.post_text_length.toLocaleString()} chars${post.media_only ? " (media-only)" : ""}`, post.post_text_length || post.media_only ? "ok" : "warn"],
    [`Visible time: ${post.post_time_visible || "not detected"}`, post.post_time_visible ? "ok" : "warn"],
    [`Outbound links: ${post.outbound_link_count}`, "info"],
    [`Comments reported: ${reported ?? "not visible"}`, "info"],
    [`Comments captured: ${post.captured_top_level_comments}`, reported && post.captured_top_level_comments === 0 ? "warn" : "info"],
    [`Replies captured: ${post.captured_replies}`, "info"],
    [`Collapsed comment controls: ${post.collapsed_controls_detected - (post.body_see_more_detected ? 1 : 0)}`, post.collapsed_controls_detected - (post.body_see_more_detected ? 1 : 0) > 0 ? "warn" : "ok"],
    [`Post “See more” control: ${post.body_see_more_detected ? "still present" : "0"}`, post.body_see_more_detected ? "bad" : "ok"],
    [`Comment sort: ${post.detected_comment_sort || "not detected"}`, /most relevant|top comments/i.test(post.detected_comment_sort || "") ? "warn" : "info"],
    reported !== null && reported > loaded ? [`Thread looks partial: ${loaded} of ~${reported} loaded`, "warn"] : null,
    ...post.critical_warnings.map((warning) => [`CRITICAL: ${warning}`, "bad"]),
    ...post.warnings.filter((warning) => !/collapsed|See more|relevance/i.test(warning)).map((warning) => [warning, "warn"])
  ].filter(Boolean);
  for (const [text, state] of rows) ui.completeness.append(line(text, state));
  ui.overrideLabel.hidden = post.critical_warnings.length === 0;
}

function renderParserHealth(post) {
  const supported = Boolean(page?.supported);
  let state = "unknown";
  let label = "Parser: n/a";
  if (supported && !(page.posts || []).length) {
    state = "warn";
    label = "Parser: no posts";
  } else if (supported && post) {
    const problems = post.critical_warnings.length || !post.source_url || (!post.post_text_length && !post.media_only);
    state = problems ? "warn" : "ok";
    label = problems ? "Parser: Warning" : "Parser: OK";
  } else if (supported) {
    state = "ok";
    label = "Parser: OK";
  }
  ui.parserHealth.dataset.state = state;
  ui.parserHealth.textContent = label;
}

function line(text, state) {
  const item = document.createElement("li");
  item.dataset.state = state;
  item.textContent = text;
  return item;
}

async function getSelectedFullPost() {
  if (!run) throw new Error("Start or resume a run first.");
  const preview = selectedPreview();
  if (!preview) throw new Error("No detected post is selected. Bring the post into view or choose it in Detected post.");
  if (page?.group_url && run.group_url && groupPath(page.group_url) !== groupPath(run.group_url)) {
    throw new Error("The active run belongs to a different Facebook group. Open the assigned group or select its run.");
  }
  const response = await sendTabMessage(activeTabId, { type: "TILLIT_EXTRACT_POST", candidate_id: preview.candidate_id });
  return response.post;
}

function overrideNoteFor(extracted) {
  if (!extracted.critical_warnings?.length) return "";
  const note = ui.overrideNote.value.trim();
  if (!note) {
    throw new Error(`Critical warning: ${extracted.critical_warnings.join(" ")} Fix it on the page (e.g. click See more) or enter an override note.`);
  }
  return note;
}

async function withAction(task) {
  if (actionInProgress) return;
  actionInProgress = true;
  renderRun();
  try {
    await task();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    actionInProgress = false;
    renderRun();
  }
}

function performAction(status) {
  return withAction(async () => {
    let reason = null;
    if (status === "SKIPPED") {
      const code = ui.skipReason.value;
      if (!code) throw new Error("Choose a skip reason before skipping.");
      if (code === "OTHER" && !ui.skipNote.value.trim()) throw new Error("Add a note for the OTHER skip reason.");
      reason = { code, note: ui.skipNote.value.trim() };
    }
    const extracted = await getSelectedFullPost();
    applyPartialThreadNote(extracted);
    if (status === "CAPTURED" && !extracted.post_text && !extracted.media_only) {
      throw new Error("No post text or media was confidently detected. Mark it for review or skip with a reason.");
    }
    // A post already in the ledger is reported as a duplicate by storage; don't ask for an override first.
    const existing = recordForPreview(extracted);
    const overrideNote = status === "CAPTURED" && !(existing && existing.status !== "NEEDS_REVIEW") ? overrideNoteFor(extracted) : "";
    const previousCount = run.captured_count;
    const result = await appendAction(run.run_id, extracted, status, reason, { overrideNote });
    await refreshRun();
    if (result.blocked) {
      setStatus(`Duplicate blocked. ${result.reason}`, true);
      return;
    }
    const record = result.record;
    setStatus(`${record.status} saved as encounter ${record.encounter_sequence}${record.sample_sequence ? `, sample #${record.sample_sequence}` : ""}${record.revision_of ? " (review resolved)" : ""}.`);
    resetActionInputs(status);
    const capturedNow = result.run.captured_count;
    if (capturedNow > previousCount && (capturedNow % CHECKPOINT_INTERVAL === 0 || capturedNow === result.run.target_count)) {
      ui.checkpointText.textContent = result.run.captured_count >= result.run.target_count
        ? `Target reached (${result.run.captured_count}). Export a checkpoint, resolve reviews, then FINALISE RUN.`
        : `Checkpoint: ${result.run.captured_count} captured. Export a recovery package now.`;
      ui.checkpointBanner.hidden = false;
    }
  });
}

function performRecapture() {
  return withAction(async () => {
    const extracted = await getSelectedFullPost();
    applyPartialThreadNote(extracted);
    const original = currentRecords().find((record) =>
      CAPTURE_STATUSES.includes(record.status) &&
      ((extracted.post_id && record.post_id === extracted.post_id) ||
       (extracted.source_url && record.source_url === extracted.source_url))
    );
    if (!original) throw new Error("No current captured record matches this post. Use CAPTURE for a new sample item.");
    await recapture(run.run_id, original.record_id, extracted, { overrideNote: overrideNoteFor(extracted) });
    await refreshRun();
    resetActionInputs("RECAPTURED");
    setStatus(`Recaptured sample #${original.sample_sequence} as a new revision; the original remains in the dataset and audit log.`);
  });
}

function performUndo() {
  return withAction(async () => {
    const result = await undoLastAction(run.run_id);
    await refreshRun();
    setStatus(result.record.revision_of
      ? "Most recent action was undone; the previous revision is current again."
      : `Most recent action was undone; encounter ${result.record.encounter_sequence} is now NEEDS REVIEW (history kept).`);
  });
}

function openCorrection(record) {
  correctionRecordId = record.record_id;
  ui.correctionTarget.textContent = `Correct encounter ${record.encounter_sequence} (currently ${record.status}) · ${record.source_url || "no permalink"}`;
  ui.correctionStatus.value = record.status === "SKIPPED" ? "CAPTURED" : "SKIPPED";
  ui.correctionReasonLabel.hidden = ui.correctionStatus.value !== "SKIPPED";
  ui.correctionSkipReason.value = "";
  ui.correctionNote.value = "";
  ui.correctionForm.hidden = false;
  ui.correctionForm.scrollIntoView({ block: "nearest" });
}

function closeCorrection() {
  correctionRecordId = null;
  ui.correctionForm.hidden = true;
}

function performCorrection() {
  return withAction(async () => {
    const status = ui.correctionStatus.value;
    let skipReason = null;
    let input = null;
    let overrideNote = "";
    if (status === "SKIPPED") {
      if (!ui.correctionSkipReason.value) throw new Error("Choose a skip reason for the correction.");
      skipReason = { code: ui.correctionSkipReason.value, note: ui.correctionNote.value.trim() };
    }
    if (status === "CAPTURED") {
      input = await getSelectedFullPost();
      applyPartialThreadNote(input);
      overrideNote = overrideNoteFor(input);
    }
    const result = await correctRecord(run.run_id, correctionRecordId, {
      status, skipReason, input, overrideNote, note: ui.correctionNote.value
    });
    closeCorrection();
    await refreshRun();
    setStatus(`Encounter ${result.record.encounter_sequence} corrected to ${result.record.status}; the change is in the audit log.`);
  });
}

function performQA() {
  if (!run) return setStatus("Start or resume a run first.", true);
  showQA(runQA(run, records, { final: Boolean(run.completed_at) }), "Run QA");
}

function showQA(result, title) {
  ui.qaOutput.hidden = false;
  const summary = result.summary || {};
  ui.qaHeading.textContent = `${title}: ${result.status} · ${result.errors.length} error(s), ${result.warnings.length} warning(s) · captured ${summary.captured_count ?? 0}, partial ${summary.partial_thread_count ?? 0}, relevance-sorted ${summary.relevance_ranked_count ?? 0}`;
  ui.qaHeading.dataset.state = result.status === "PASS" ? "ok" : "bad";
  ui.qaList.replaceChildren(
    ...result.errors.slice(0, 40).map((text) => line(text, "bad")),
    ...result.warnings.slice(0, 40).map((text) => line(text, "warn"))
  );
  setStatus(`QA ${result.status}: ${result.errors.length} error(s), ${result.warnings.length} warning(s).`, result.status !== "PASS");
}

function finaliseRun() {
  return withAction(async () => {
    const result = runQA(run, records, { final: true });
    if (result.status !== "PASS") {
      showQA(result, "Finalisation blocked");
      return;
    }
    run.completed_at = new Date().toISOString();
    await updateRun(run);
    try {
      await exportCurrentRun(true);
    } catch (error) {
      run.completed_at = null;
      await updateRun(run);
      throw new Error(`Final export failed; the run was reopened. ${error.message}`);
    }
    await refreshRunList();
    await refreshRun();
    setStatus("Run passed final QA. Upload the final ZIP unchanged to 01_INCOMING/<group code>/ and record it in the Collection Register.");
  });
}

async function exportCurrentRun(final) {
  if (!run) throw new Error("Start or resume a run first.");
  const { zip, qa } = await buildRunPackage(run, records, audit, { final });
  const filename = packageFilename(run, { checkpoint: !final });
  await downloadBytes(zip, "application/zip", filename);
  await logAudit(run.run_id, final ? "FINAL_EXPORTED" : "CHECKPOINT_EXPORTED", {
    filename, captured_count: run.captured_count, qa_status: qa.status
  });
  audit = await listAudit(run.run_id);
  if (!final) {
    setStatus(qa.status === "FAIL"
      ? `Checkpoint ${filename} saved (QA shows ${qa.errors.length} open issue(s); normal mid-run).`
      : `Checkpoint ${filename} saved.`);
  }
}

async function selfTest() {
  const button = $("#self-test");
  button.disabled = true;
  const passed = [];
  try {
    if (!EXTENSION_VERSION) throw new Error("Extension version is unavailable.");
    passed.push(`version ${EXTENSION_VERSION}`, `schema ${SCHEMA_VERSION}`);
    await runSelfTest();
    passed.push("IndexedDB open/write/read/delete", "storage");
    const granted = await chrome.permissions.contains({ permissions: ["storage", "sidePanel", "downloads"], origins: ["https://www.facebook.com/*"] });
    if (!granted) throw new Error("Required permissions are missing.");
    passed.push("permissions");
    const packageBytes = createZip({ "self-test.txt": "ok" });
    if (readStoredZip(packageBytes).get("self-test.txt") !== "ok") throw new Error("ZIP export round-trip failed.");
    if (!chrome.downloads?.download) throw new Error("Download API is unavailable.");
    passed.push("export");
    const response = await sendTabMessage(await resolveActiveTab(), { type: "TILLIT_GET_PAGE_STATE" });
    if (!response?.ok) throw new Error("Content-script communication check failed.");
    passed.push(`content script (${response.supported ? `${response.posts.length} post(s) detected` : "not a group page"})`);
    setStatus(`Self Test passed: ${passed.join(" · ")}.`);
  } catch (error) {
    setStatus(`Self Test failed after [${passed.join(", ")}]: ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
}

async function refreshPage({ quiet = false } = {}) {
  try {
    const tabId = await resolveActiveTab();
    const response = await sendTabMessage(tabId, { type: "TILLIT_GET_PAGE_STATE" });
    page = response;
    renderPage();
    updatePageBadges();
    if (!quiet) setStatus("Detected posts refreshed from the currently loaded page DOM.");
  } catch (error) {
    page = null;
    renderPage();
    if (!quiet) setStatus(`Could not read the current page: ${error.message}. Reload the Facebook tab if the extension was just installed or updated.`, true);
  }
}

async function updatePageBadges() {
  if (!page?.supported || activeTabId === null) return;
  const statuses = currentRecords().filter((record) => record.source_url)
    .map((record) => [record.source_url, CAPTURE_STATUSES.includes(record.status)
      ? `CAPTURED #${String(record.sample_sequence).padStart(3, "0")}` : record.status]);
  try {
    await sendTabMessage(activeTabId, { type: "TILLIT_SET_BADGES", statuses, selected_candidate: manualCandidate });
  } catch {
    // Badges are cosmetic; the next page refresh retries.
  }
}

async function downloadBytes(bytes, mime, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  try {
    if (chrome.downloads?.download) {
      await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "uniquify" });
    } else {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

async function resolveActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs[0]?.id) throw new Error("No active browser tab is available.");
  activeTabId = tabs[0].id;
  return activeTabId;
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    if (tabId === null || tabId === undefined) {
      reject(new Error("No active Facebook tab."));
      return;
    }
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else if (response?.ok === false) reject(new Error(response.error));
      else resolve(response);
    });
  });
}

function applyPartialThreadNote(extracted) {
  if (!ui.partialThread.checked) return;
  extracted.partial_thread = true;
  if (ui.partialNote.value.trim()) {
    extracted.warnings.push(`Collector partial-thread note: ${ui.partialNote.value.trim()}`);
  } else {
    extracted.warnings.push("Collector marked thread partial (PARTIAL_THREAD); reason not entered.");
  }
}

function resetActionInputs(status) {
  ui.skipNote.value = "";
  ui.partialNote.value = "";
  ui.overrideNote.value = "";
  ui.partialThread.checked = false;
  ui.partialNoteLabel.hidden = true;
  if (status === "SKIPPED") {
    ui.skipReason.value = "";
    ui.skipNoteLabel.hidden = true;
  }
  manualCandidate = "";
}

function groupPath(url) {
  try {
    const path = new URL(url).pathname.split("/").filter(Boolean);
    return path[0] === "groups" ? path.slice(0, 2).join("/") : "";
  } catch {
    return "";
  }
}

function groupRootUrl(url) {
  return `https://www.facebook.com/${groupPath(url)}/`;
}

function groupCodeFromUrl(url) {
  return groupPath(url).split("/")[1] || "";
}

function shortUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname.replace(/^\/groups\/[^/]+/, "…")}${parsed.search}`;
  } catch {
    return url;
  }
}

function setStatus(message, isError = false) {
  ui.status.textContent = message;
  ui.status.dataset.error = isError ? "true" : "false";
}

try {
  await refreshRunList();
  await refreshRun();
  await refreshPage({ quiet: true });
  if (ui.status.dataset.error === "true") {
    // Keep a version-change notice from refreshRun visible.
  } else if (run && !run.completed_at) {
    setStatus(`Resumed ${run.run_id}: ${run.captured_count}/${run.target_count} captured. Confirm the Facebook feed position before continuing.`);
  } else if (!run) {
    setStatus("Open the assigned group, choose the agreed post order, then start a new run.");
  }
} catch (error) {
  setStatus(`Could not load local runs: ${error.message}`, true);
}
