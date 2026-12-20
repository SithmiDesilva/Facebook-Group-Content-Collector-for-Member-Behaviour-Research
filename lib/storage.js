import { CAPTURE_STATUSES, createRecord, validateTargetCount } from "./schema.js";
import { canonicalPostKey, contentHash, normalizeText } from "./normalize.js";

const DATABASE_NAME = "tillit-research";
const DATABASE_VERSION = 1;
const ACTIVE_RUN_KEY = "activeRunId";

let databasePromise;

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error("IndexedDB is unavailable."));
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("runs")) db.createObjectStore("runs", { keyPath: "run_id" });
      if (!db.objectStoreNames.contains("records")) {
        const records = db.createObjectStore("records", { keyPath: "record_id" });
        records.createIndex("run_id", "run_id", { unique: false });
      }
      if (!db.objectStoreNames.contains("audit")) {
        const audit = db.createObjectStore("audit", { keyPath: "audit_id" });
        audit.createIndex("run_id", "run_id", { unique: false });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error || new Error("Could not open the research database."));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Database request failed."));
  });
}

async function transact(storeNames, mode, perform) {
  const db = await openDatabase();
  const transaction = db.transaction(storeNames, mode);
  const completed = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error("Database transaction was aborted."));
    transaction.onerror = () => reject(transaction.error || new Error("Database transaction failed."));
  });
  try {
    const result = await perform(transaction);
    await completed;
    return result;
  } catch (error) {
    try { transaction.abort(); } catch { /* The transaction may already have completed. */ }
    await completed.catch(() => {});
    throw error;
  }
}

function storageArea() {
  if (!globalThis.chrome?.storage?.local) throw new Error("Chrome local storage is unavailable.");
  return chrome.storage.local;
}

let lastAuditTime = 0;
function auditEvent(runId, action, recordId = null, details = {}) {
  // Strictly increasing timestamps keep the audit log orderable even for actions in the same millisecond.
  lastAuditTime = Math.max(Date.now(), lastAuditTime + 1);
  return {
    audit_id: crypto.randomUUID(),
    run_id: runId,
    action,
    record_id: recordId,
    occurred_at: new Date(lastAuditTime).toISOString(),
    details
  };
}

function activeRecords(records) {
  return records.filter((record) => record.is_current);
}

const isCapture = (record) => CAPTURE_STATUSES.includes(record.status);

// Sample sequence always follows encounter order, so a review resolved later slots into its encounter position.
function updateRunCounts(run, records) {
  const current = activeRecords(records);
  for (const record of current) if (!isCapture(record)) record.sample_sequence = null;
  const captured = current.filter(isCapture).sort((a, b) => a.encounter_sequence - b.encounter_sequence);
  captured.forEach((record, index) => { record.sample_sequence = index + 1; });
  run.encounter_count = records.filter((record) => !record.revision_of).length;
  run.captured_count = captured.length;
  run.skipped_count = current.filter((record) => record.status === "SKIPPED").length;
  run.review_count = current.filter((record) => record.status === "NEEDS_REVIEW").length;
  run.partial_thread_count = captured.filter((record) => record.partial_thread).length;
  run.warnings_summary = current.flatMap((record) => record.critical_warnings);
  run.duplicate_count ||= 0;
  return run;
}

function sameStableReference(input, record) {
  if (input.post_id && record.post_id && normalizeText(input.post_id) === record.post_id) return true;
  return Boolean(input.source_url && record.source_url && canonical(input.source_url) === canonical(record.source_url));
}

async function loadRun(tx, runId) {
  const run = await requestValue(tx.objectStore("runs").get(runId));
  if (!run) throw new Error("The active run no longer exists.");
  if (run.completed_at) throw new Error("This run is finalised and cannot be changed.");
  const records = await requestValue(tx.objectStore("records").index("run_id").getAll(runId));
  updateRunCounts(run, records);
  return { run, records };
}

function persist(tx, run, records, event) {
  updateRunCounts(run, records);
  const store = tx.objectStore("records");
  records.forEach((item) => store.put(item));
  tx.objectStore("runs").put(run);
  if (event) tx.objectStore("audit").add(event);
}

export async function createRun(run) {
  await transact(["runs", "audit"], "readwrite", async (tx) => {
    tx.objectStore("runs").add(run);
    tx.objectStore("audit").add(auditEvent(run.run_id, "RUN_CREATED", null, {
      extension_version: run.extension_version,
      post_order_label: run.post_order_label
    }));
  });
  await storageArea().set({ [ACTIVE_RUN_KEY]: run.run_id });
  return run;
}

export async function getRun(runId) {
  return transact(["runs"], "readonly", (tx) => requestValue(tx.objectStore("runs").get(runId)));
}

export async function getActiveRun() {
  const pointer = await storageArea().get(ACTIVE_RUN_KEY);
  if (!pointer[ACTIVE_RUN_KEY]) return null;
  return getRun(pointer[ACTIVE_RUN_KEY]);
}

export async function setActiveRun(runId) {
  if (runId && !(await getRun(runId))) throw new Error("The selected run does not exist.");
  await storageArea().set({ [ACTIVE_RUN_KEY]: runId || "" });
}

export async function listRuns() {
  return transact(["runs"], "readonly", (tx) => requestValue(tx.objectStore("runs").getAll()));
}

export async function listRecords(runId) {
  return transact(["records"], "readonly", (tx) =>
    requestValue(tx.objectStore("records").index("run_id").getAll(runId))
  );
}

export async function listAudit(runId) {
  return transact(["audit"], "readonly", (tx) =>
    requestValue(tx.objectStore("audit").index("run_id").getAll(runId))
  );
}

/**
 * Records one encountered post as CAPTURED, SKIPPED or NEEDS_REVIEW in a single transaction.
 * A post already in the ledger is blocked (never a second encounter); an open NEEDS_REVIEW item for the same post
 * is resolved as a linked revision that keeps its encounter sequence.
 * Returns { record, run } on success or { blocked: true, duplicate, reason, run } when a duplicate was blocked.
 */
export async function appendAction(runId, input, status, skipReason = null, { overrideNote = "" } = {}) {
  if (!["CAPTURED", "SKIPPED", "NEEDS_REVIEW"].includes(status)) throw new Error(`Unsupported action: ${status}`);
  return transact(["runs", "records", "audit"], "readwrite", async (tx) => {
    const { run, records } = await loadRun(tx, runId);
    const current = activeRecords(records);
    const hasStableReference = Boolean(input.post_id || input.source_url);
    const hash = contentHash(input.post_text, input.source_url, input.post_id);

    const stableMatch = hasStableReference && current.find((record) => sameStableReference(input, record));
    const hashMatch = !hasStableReference && current.find((record) =>
      !record.post_id && !record.source_url && record.content_hash === hash &&
      (record.status === "NEEDS_REVIEW" || (status === "CAPTURED" && isCapture(record)))
    );
    const match = stableMatch || hashMatch;
    const reviewToResolve = match?.status === "NEEDS_REVIEW" ? match : null;

    if (match && !reviewToResolve) {
      run.duplicate_count += 1;
      const reason = stableMatch
        ? `Already in the ledger as ${match.status} (encounter ${match.encounter_sequence}${match.sample_sequence ? `, sample #${match.sample_sequence}` : ""}). Use RECAPTURE or Correct entry instead.`
        : `Same content as captured sample #${match.sample_sequence} (no stable URL/ID). Skip it as DUPLICATE_OR_REPOST if it is a repost.`;
      persist(tx, run, records, auditEvent(runId, "DUPLICATE_BLOCKED", null, {
        attempted_status: status,
        duplicate_of: match.record_id,
        matched_by: stableMatch ? "post_id_or_url" : "content_hash",
        source_url: input.source_url || null
      }));
      return { blocked: true, duplicate: match, reason, run };
    }

    if (run.captured_count >= run.target_count && !reviewToResolve) {
      throw new Error(`The target of ${run.target_count} captured posts has been reached. Finalise the run or correct an existing record.`);
    }
    if (status === "CAPTURED" && run.captured_count >= run.target_count) {
      throw new Error(`The target of ${run.target_count} captured posts has been reached. Resolve this review as skipped or correct an existing sample first.`);
    }

    const record = createRecord(
      input,
      run,
      reviewToResolve?.encounter_sequence || run.encounter_count + 1,
      status,
      skipReason,
      reviewToResolve?.record_id || null,
      { overrideNote }
    );
    if (reviewToResolve) reviewToResolve.is_current = false;
    if (!run.first_encountered_at) {
      run.first_encounter_url = record.source_url;
      run.first_encountered_at = record.captured_at;
    }
    records.push(record);
    persist(tx, run, records, auditEvent(runId, status, record.record_id, {
      source_url: record.source_url,
      ...(reviewToResolve ? { resolved_review: reviewToResolve.record_id } : {}),
      ...(record.warning_overrides.length ? { warning_overrides: record.warning_overrides } : {})
    }));
    return { record, run };
  });
}

export async function recapture(runId, originalRecordId, input, { overrideNote = "" } = {}) {
  return transact(["runs", "records", "audit"], "readwrite", async (tx) => {
    const { run, records } = await loadRun(tx, runId);
    const original = records.find((record) => record.record_id === originalRecordId && record.is_current);
    if (!original || !isCapture(original)) throw new Error("Choose a current captured record to recapture.");
    const revised = createRecord(input, run, original.encounter_sequence, "RECAPTURED", null, original.record_id, { overrideNote });
    original.is_current = false;
    records.push(revised);
    persist(tx, run, records, auditEvent(runId, "RECAPTURED", revised.record_id, {
      revision_of: original.record_id
    }));
    return { record: revised, run };
  });
}

/**
 * Audited correction of an earlier ledger entry (e.g. a substantive post skipped by mistake).
 * Creates a linked revision with the same encounter sequence; the original stays in the dataset and audit log.
 * Correcting to CAPTURED requires a fresh extraction of the same post (`input`).
 */
export async function correctRecord(runId, recordId, { status, skipReason = null, note, input = null, overrideNote = "" }) {
  const reason = normalizeText(note);
  if (!reason) throw new Error("A correction reason is required for the audit log.");
  if (!["CAPTURED", "SKIPPED", "NEEDS_REVIEW"].includes(status)) throw new Error(`Unsupported correction status: ${status}`);
  return transact(["runs", "records", "audit"], "readwrite", async (tx) => {
    const { run, records } = await loadRun(tx, runId);
    const original = records.find((record) => record.record_id === recordId && record.is_current);
    if (!original) throw new Error("Only the current revision of a ledger entry can be corrected.");
    if (original.status === status && status !== "SKIPPED") throw new Error(`The entry is already ${status}.`);
    let source = original;
    if (status === "CAPTURED") {
      if (!input) throw new Error("Bring the post into view and select it to correct it to CAPTURED.");
      if ((original.post_id || original.source_url) && !sameStableReference(input, original)) {
        throw new Error("The selected post does not match this ledger entry.");
      }
      if (!isCapture(original) && run.captured_count >= run.target_count) {
        throw new Error(`The target of ${run.target_count} is reached. Correct a later capture to SKIPPED first.`);
      }
      source = input;
    }
    const revised = createRecord(source, run, original.encounter_sequence, status, skipReason, original.record_id,
      { overrideNote: status === "CAPTURED" ? overrideNote : "" });
    revised.correction_note = reason;
    original.is_current = false;
    records.push(revised);
    persist(tx, run, records, auditEvent(runId, "CORRECTION", revised.record_id, {
      revision_of: original.record_id,
      from_status: original.status,
      to_status: status,
      note: reason
    }));
    return { record: revised, run };
  });
}

export async function undoLastAction(runId) {
  return transact(["runs", "records", "audit"], "readwrite", async (tx) => {
    const { run, records } = await loadRun(tx, runId);
    const events = await requestValue(tx.objectStore("audit").index("run_id").getAll(runId));
    const orderedEvents = events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    const undoneEvents = new Set(orderedEvents
      .filter((item) => item.action === "UNDO")
      .map((item) => item.details?.undone_event_id));
    const event = orderedEvents.filter((item) => item.record_id && item.action !== "UNDO" && !undoneEvents.has(item.audit_id)).at(-1);
    const record = event && records.find((item) => item.record_id === event.record_id && item.is_current);
    if (!record) throw new Error("There is no recent status action to undo.");
    // The encounter is never erased: a fresh action is reverted to NEEDS_REVIEW, a revision restores its predecessor.
    record.status = "NEEDS_REVIEW";
    record.sample_sequence = null;
    record.skip_reason = null;
    record.critical_warnings = [];
    record.warnings = [...record.warnings, `Previous ${event.action} action was undone.`];
    if (record.revision_of) {
      const previous = records.find((item) => item.record_id === record.revision_of);
      if (previous) previous.is_current = true;
      record.is_current = false;
    }
    persist(tx, run, records, auditEvent(runId, "UNDO", record.record_id, {
      undone_action: event.action,
      undone_event_id: event.audit_id
    }));
    return { record, run };
  });
}

/**
 * Changes how many substantive posts the run must capture. Allowed at any time before finalisation, but never below
 * the posts already captured (correct surplus captures to SKIPPED first). Every change is kept in
 * run.target_history and the audit log, and final QA checks against the current target.
 */
export async function setTargetCount(runId, value, { note = "" } = {}) {
  const target = validateTargetCount(value);
  return transact(["runs", "records", "audit"], "readwrite", async (tx) => {
    const { run, records } = await loadRun(tx, runId);
    if (target === run.target_count) return { run, changed: false };
    if (target < run.captured_count) {
      throw new Error(`Target cannot be lower than the ${run.captured_count} posts already captured. Correct surplus captures to SKIPPED first.`);
    }
    const change = { from: run.target_count, to: target, changed_at: new Date().toISOString(), note: normalizeText(note) };
    run.target_count = target;
    run.target_history = [...(run.target_history || []), change];
    persist(tx, run, records, auditEvent(runId, "TARGET_CHANGED", null, change));
    return { run, changed: true };
  });
}

export async function logAudit(runId, action, details = {}) {
  return transact(["audit"], "readwrite", (tx) => {
    tx.objectStore("audit").add(auditEvent(runId, action, null, details));
  });
}

// Records a mid-run extension update in the run manifest instead of silently mixing parser versions.
export async function noteExtensionVersion(runId, version) {
  return transact(["runs", "audit"], "readwrite", async (tx) => {
    const run = await requestValue(tx.objectStore("runs").get(runId));
    if (!run || run.completed_at || !version) return { run, changed: false };
    const used = run.extension_versions_used || [run.extension_version];
    if (used.includes(version)) return { run, changed: false };
    run.extension_versions_used = [...used, version];
    tx.objectStore("runs").put(run);
    tx.objectStore("audit").add(auditEvent(runId, "EXTENSION_VERSION_CHANGED", null, {
      previous_versions: used,
      new_version: version
    }));
    return { run, changed: true };
  });
}

export async function updateRun(run) {
  return transact(["runs"], "readwrite", (tx) => {
    tx.objectStore("runs").put(run);
    return run;
  });
}

export async function runSelfTest() {
  const db = await openDatabase();
  const key = `self-test-${crypto.randomUUID()}`;
  const test = { run_id: key, self_test: true };
  await transact(["runs"], "readwrite", (tx) => {
    tx.objectStore("runs").put(test);
  });
  const readBack = await getRun(key);
  await transact(["runs"], "readwrite", (tx) => {
    tx.objectStore("runs").delete(key);
  });
  const removed = await getRun(key);
  if (readBack?.run_id !== key || removed !== undefined) throw new Error("IndexedDB read/write/delete check failed.");
  await storageArea().set({ tillitSelfTest: true });
  const storageCheck = await storageArea().get("tillitSelfTest");
  await storageArea().remove("tillitSelfTest");
  if (!storageCheck.tillitSelfTest || !db) throw new Error("Chrome storage check failed.");
  return true;
}

function canonical(value) {
  return canonicalPostKey(value) || value;
}
