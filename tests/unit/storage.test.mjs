import test from "node:test";
import assert from "node:assert/strict";
import {
  createRun as buildRun,
  SCHEMA_VERSION
} from "../../lib/schema.js";
import { runQA } from "../../lib/qa.js";
import { installMemoryIndexedDB, memoryStorageArea } from "./idb-memory.mjs";

installMemoryIndexedDB();
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: "1.0.0" }) },
  storage: { local: memoryStorageArea() }
};

const storage = await import("../../lib/storage.js");
const run = buildRun({
  groupCode: "GF_US_01",
  groupUrl: "https://www.facebook.com/groups/example/",
  collectorId: "TM03",
  sortLabel: "Newest posts"
});

function post(id, text = `Post ${id}`) {
  return {
    source_url: `https://www.facebook.com/groups/example/posts/${id}/`,
    post_id: id,
    post_time_visible: "2h",
    post_text: text,
    media_only: false,
    outbound_links: [],
    reported_comment_count: 0,
    captured_top_level_comments: 0,
    captured_replies: 0,
    comments: [],
    collapsed_controls_detected: 0,
    body_see_more_detected: false,
    detected_comment_sort: "All comments",
    partial_thread: false,
    warnings: [],
    critical_warnings: [],
    parser_strategies: ["test"]
  };
}

let currentRun;
async function refresh(runId = run.run_id) {
  currentRun = await storage.getRun(runId);
  return storage.listRecords(runId);
}
const qaErrors = (records) => runQA(currentRun, records).errors;

test("persists runs and blocks duplicate encounters by post ID/URL without adding ledger entries", async () => {
  await storage.createRun(run);
  assert.equal((await storage.getActiveRun()).run_id, run.run_id);

  const captured = await storage.appendAction(run.run_id, post("101"), "CAPTURED");
  assert.equal(captured.record.sample_sequence, 1);
  assert.equal(captured.run.first_encounter_url, "https://www.facebook.com/groups/example/posts/101/");

  const again = await storage.appendAction(run.run_id, post("101"), "CAPTURED");
  assert.equal(again.blocked, true);
  assert.match(again.reason, /Already in the ledger as CAPTURED/);
  const sameUrl = await storage.appendAction(run.run_id,
    { ...post("101"), post_id: null, source_url: "https://www.facebook.com/groups/example/posts/101/?ref=feed" },
    "SKIPPED", { code: "OFF_TOPIC", note: "" });
  assert.equal(sameUrl.blocked, true, "a post already in the ledger cannot become a second encounter");
  assert.equal(sameUrl.run.duplicate_count, 2);
  assert.equal(sameUrl.run.encounter_count, 1);
  assert.equal((await storage.listRecords(run.run_id)).length, 1);
  assert.ok((await storage.listAudit(run.run_id)).some((event) => event.action === "DUPLICATE_BLOCKED"));
});

test("a review resolved later takes the sample position of its encounter", async () => {
  await storage.appendAction(run.run_id, post("202"), "NEEDS_REVIEW");
  await storage.appendAction(run.run_id, post("303"), "CAPTURED");
  let records = await refresh();
  assert.equal(records.find((record) => record.post_id === "303").sample_sequence, 2);

  const unresolved = records.find((record) => record.status === "NEEDS_REVIEW");
  const resolution = await storage.appendAction(run.run_id, post("202", "Reviewed post"), "CAPTURED");
  assert.equal(resolution.record.revision_of, unresolved.record_id);
  assert.equal(resolution.record.encounter_sequence, unresolved.encounter_sequence);
  assert.equal(resolution.record.sample_sequence, 2);
  assert.equal(resolution.run.review_count, 0);
  records = await refresh();
  assert.equal(records.find((record) => record.is_current && record.post_id === "303").sample_sequence, 3);
  assert.deepEqual(qaErrors(records), []);

  await storage.undoLastAction(run.run_id);
  records = await refresh();
  assert.equal(records.find((record) => record.record_id === unresolved.record_id).is_current, true);
  assert.equal(currentRun.review_count, 1);
  assert.equal(records.find((record) => record.is_current && record.post_id === "303").sample_sequence, 2);

  const skippedReview = await storage.appendAction(run.run_id, post("202"), "SKIPPED", { code: "NO_SUBSTANTIVE_CONTENT", note: "" });
  assert.equal(skippedReview.record.revision_of, unresolved.record_id);
  assert.equal(skippedReview.run.review_count, 0);
  assert.deepEqual(qaErrors(await refresh()), []);
});

test("recapture creates a linked revision; undo restores the original", async () => {
  let records = await refresh();
  const sourceRecord = records.find((record) => record.is_current && record.post_id === "101");
  const revision = await storage.recapture(run.run_id, sourceRecord.record_id, post("101", "Corrected capture"));
  assert.equal(revision.record.status, "RECAPTURED");
  assert.equal(revision.record.revision_of, sourceRecord.record_id);
  assert.equal(revision.record.sample_sequence, sourceRecord.sample_sequence);
  assert.equal(revision.run.captured_count, 2, "a recapture is not a second sample item");
  await storage.undoLastAction(run.run_id);
  records = await refresh();
  assert.equal(records.find((record) => record.record_id === sourceRecord.record_id).is_current, true);
  assert.ok((await storage.listAudit(run.run_id)).some((event) => event.action === "UNDO"));
});

test("corrects an older mistaken skip with an audit reason and keeps sample order", async () => {
  let records = await refresh();
  const skipped = records.find((record) => record.is_current && record.status === "SKIPPED");
  await assert.rejects(storage.correctRecord(run.run_id, skipped.record_id, { status: "CAPTURED", note: "" }), /reason is required/);
  await assert.rejects(storage.correctRecord(run.run_id, skipped.record_id, { status: "CAPTURED", note: "Was substantive" }), /select it/);
  await assert.rejects(storage.correctRecord(run.run_id, skipped.record_id,
    { status: "CAPTURED", note: "Was substantive", input: post("999") }), /does not match/);
  const corrected = await storage.correctRecord(run.run_id, skipped.record_id, {
    status: "CAPTURED", note: "Validator: substantive product question", input: post("202", "Reopened full post")
  });
  assert.equal(corrected.record.status, "CAPTURED");
  assert.equal(corrected.record.correction_note, "Validator: substantive product question");
  assert.equal(corrected.record.encounter_sequence, skipped.encounter_sequence);
  records = await refresh();
  const ordered = records.filter((record) => record.is_current && record.sample_sequence)
    .sort((a, b) => a.sample_sequence - b.sample_sequence).map((record) => record.post_id);
  assert.deepEqual(ordered, ["101", "202", "303"]);
  assert.deepEqual(qaErrors(records), []);
  const event = (await storage.listAudit(run.run_id)).find((item) => item.action === "CORRECTION");
  assert.equal(event.details.from_status, "SKIPPED");
});

test("hash-only duplicates block capture but still allow an explicit skip", async () => {
  const noReference = { ...post("unused"), source_url: null, post_id: null, post_text: "Unreferenced duplicate text" };
  const first = await storage.appendAction(run.run_id, noReference, "CAPTURED", null,
    { overrideNote: "Shared without a permalink" });
  assert.equal(first.record.status, "CAPTURED");
  const duplicate = await storage.appendAction(run.run_id, noReference, "CAPTURED");
  assert.equal(duplicate.blocked, true);
  assert.match(duplicate.reason, /Same content/);
  const repost = await storage.appendAction(run.run_id, noReference, "SKIPPED",
    { code: "DUPLICATE_OR_REPOST", note: "Repost of earlier text." });
  assert.equal(repost.record.status, "SKIPPED");
  assert.equal(repost.record.revision_of, null);
});

test("critical warnings stay unresolved without an override note and are recorded with one", async () => {
  const truncated = { ...post("404"), critical_warnings: ["Post body text may be truncated (See more not expanded)."] };
  const withoutNote = await storage.appendAction(run.run_id, truncated, "CAPTURED");
  assert.equal(withoutNote.record.critical_warnings.length, 1);
  assert.ok(qaErrors(await refresh()).some((error) => error.includes("unresolved critical")));
  await storage.undoLastAction(run.run_id);
  const withNote = await storage.appendAction(run.run_id, truncated, "CAPTURED", null,
    { overrideNote: "Facebook offers no expansion for this post." });
  assert.equal(withNote.record.critical_warnings.length, 0);
  assert.equal(withNote.record.warning_overrides[0].note, "Facebook offers no expansion for this post.");
  assert.deepEqual(qaErrors(await refresh()), []);
});

test("records a mid-run extension update in the manifest", async () => {
  const first = await storage.noteExtensionVersion(run.run_id, "1.0.0");
  assert.equal(first.changed, false);
  const updated = await storage.noteExtensionVersion(run.run_id, "1.0.1");
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.run.extension_versions_used, ["1.0.0", "1.0.1"]);
  assert.ok((await storage.listAudit(run.run_id)).some((event) => event.action === "EXTENSION_VERSION_CHANGED"));
});

test("enforces the capture target and refuses changes to a finalised run", async () => {
  const small = {
    ...buildRun({ groupCode: "GF_US_02", groupUrl: "https://www.facebook.com/groups/two/", collectorId: "TM04", sortLabel: "New" }),
    target_count: 1
  };
  await storage.createRun(small);
  await storage.appendAction(small.run_id, post("1"), "CAPTURED");
  await assert.rejects(storage.appendAction(small.run_id, post("2"), "SKIPPED", { code: "OFF_TOPIC", note: "" }), /target of 1/);

  // Raising the target re-opens capture; it can never drop below what is already captured.
  const raised = await storage.setTargetCount(small.run_id, "3", { note: "Group is very active" });
  assert.equal(raised.changed, true);
  assert.equal(raised.run.target_count, 3);
  await storage.appendAction(small.run_id, post("2"), "CAPTURED");
  await assert.rejects(storage.setTargetCount(small.run_id, 1), /lower than the 2 posts already captured/);
  await assert.rejects(storage.setTargetCount(small.run_id, 0), /whole number/);
  const lowered = await storage.setTargetCount(small.run_id, 2);
  assert.deepEqual(lowered.run.target_history.map(({ from, to }) => [from, to]), [[1, 3], [3, 2]]);
  assert.equal((await storage.setTargetCount(small.run_id, 2)).changed, false);
  const events = (await storage.listAudit(small.run_id)).filter((event) => event.action === "TARGET_CHANGED");
  assert.equal(events[0].details.note, "Group is very active");
  const smallRecords = await storage.listRecords(small.run_id);
  assert.equal(runQA(lowered.run, smallRecords, { final: true }).status, "PASS", "a reduced target can be finalised");

  const finalRun = await storage.getRun(small.run_id);
  finalRun.completed_at = new Date().toISOString();
  await storage.updateRun(finalRun);
  await assert.rejects(storage.undoLastAction(small.run_id), /finalised/);
  await assert.rejects(storage.setTargetCount(small.run_id, 5), /finalised/);
  await storage.setActiveRun(run.run_id);
});

test("restores run records across reopened storage handles and passes the storage self-test", async () => {
  const runs = await storage.listRuns();
  assert.equal(runs.length, 2);
  assert.equal(runs[0].schema_version, SCHEMA_VERSION);
  assert.equal((await storage.getActiveRun()).run_id, run.run_id);
  const records = await storage.listRecords(run.run_id);
  assert.equal(records.filter((record) => !record.revision_of).length, (await storage.getRun(run.run_id)).encounter_count);
  assert.equal(await storage.runSelfTest(), true);
});
