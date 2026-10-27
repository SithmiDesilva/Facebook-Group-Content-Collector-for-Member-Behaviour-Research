import test from "node:test";
import assert from "node:assert/strict";
import { runQA, validateRecord, validateRecords } from "../../lib/qa.js";
import { SCHEMA_VERSION, DEFAULT_TARGET_COUNT } from "../../lib/schema.js";

function makeRun() {
  return {
    schema_version: SCHEMA_VERSION,
    extension_version: "1.0.0",
    run_id: "run-1",
    group_code: "GF_US_01",
    collector_id: "TM03",
    target_count: DEFAULT_TARGET_COUNT,
    group_url: "https://www.facebook.com/groups/example/",
    post_order_label: "Newest posts first",
    started_at: "2026-01-01T00:00:00.000Z"
  };
}

function makeRecord(index, override = {}) {
  return {
    record_id: `record-${index}`,
    run_id: "run-1",
    group_code: "GF_US_01",
    collector_id: "TM03",
    extension_version: "1.0.0",
    encounter_sequence: index,
    sample_sequence: index,
    status: "CAPTURED",
    skip_reason: null,
    source_url: `https://www.facebook.com/groups/example/posts/${index}`,
    source_warning: null,
    post_id: String(index),
    post_time_visible: "2h",
    post_text: `Research post ${index}`,
    media_only: false,
    outbound_links: [],
    reported_comment_count: null,
    captured_top_level_comments: 0,
    captured_replies: 0,
    comments: [],
    collapsed_controls_detected: 0,
    body_see_more_detected: false,
    detected_comment_sort: null,
    partial_thread: false,
    warnings: [],
    critical_warnings: [],
    parser_strategies: ["test-fixture"],
    content_hash: `hash-${index}`,
    captured_at: "2026-01-01T00:00:00.000Z",
    revision_of: null,
    is_current: true,
    anonymisation_mode: "no-author-export",
    ...override
  };
}

test("accepts a complete captured record", () => {
  assert.deepEqual(validateRecord(makeRecord(1)), []);
});

test("reports missing required record fields", () => {
  const result = validateRecords([{}]);
  assert.ok(result.errors.some((error) => error.includes("record_id is required")));
  assert.ok(result.errors.some((error) => error.includes("encounter_sequence must be positive")));
  assert.ok(result.errors.some((error) => error.includes("status is missing or invalid")));
});

test("final QA passes exactly 150 records and fails at 149", () => {
  const complete = Array.from({ length: DEFAULT_TARGET_COUNT }, (_, index) => makeRecord(index + 1));
  assert.equal(runQA(makeRun(), complete, { final: true }).status, "PASS");
  const incomplete = runQA(makeRun(), complete.slice(0, -1), { final: true });
  assert.equal(incomplete.status, "FAIL");
  assert.ok(incomplete.errors.some((error) => error.includes("exactly 150")));
});

test("final QA uses the run's own target, smaller or larger than the default", () => {
  const records = (count) => Array.from({ length: count }, (_, index) => makeRecord(index + 1));
  const small = { ...makeRun(), target_count: 20 };
  assert.equal(runQA(small, records(20), { final: true }).status, "PASS");
  const short = runQA(small, records(19), { final: true });
  assert.ok(short.errors.some((error) => error.includes("exactly 20 captured posts")));
  const large = { ...makeRun(), target_count: 200 };
  assert.equal(runQA(large, records(200), { final: true }).status, "PASS");
  assert.equal(runQA(large, records(150), { final: true }).status, "FAIL");
  assert.ok(runQA({ ...makeRun(), target_count: 0 }, []).errors.some((error) => error.includes("target_count")));
  const changed = runQA({ ...small, target_history: [{ from: 150, to: 20, changed_at: "2026-01-01T00:00:00.000Z", note: "" }] }, records(20), { final: true });
  assert.equal(changed.status, "PASS");
  assert.ok(changed.warnings.some((warning) => warning.includes("Target was changed during the run: 150 -> 20")));
});

test("final QA refuses unresolved review items even when the target is met", () => {
  const records = Array.from({ length: DEFAULT_TARGET_COUNT }, (_, index) => makeRecord(index + 1));
  records.push(makeRecord(DEFAULT_TARGET_COUNT + 1, {
    status: "NEEDS_REVIEW",
    sample_sequence: null
  }));
  assert.ok(runQA(makeRun(), records, { final: true }).errors.some((error) => error.includes("unresolved NEEDS_REVIEW")));
});

test("QA detects skipped items without a reason, duplicate URL, and raw identity fields", () => {
  const records = [
    makeRecord(1),
    makeRecord(2, { status: "SKIPPED", sample_sequence: null, skip_reason: null }),
    makeRecord(3, { source_url: "https://www.facebook.com/groups/example/posts/1", sample_sequence: 2 }),
    makeRecord(4, { sample_sequence: 3, author_profile_url: "https://facebook.com/profile.php?id=123" })
  ];
  const result = runQA(makeRun(), records);
  assert.ok(result.errors.some((error) => error.includes("SKIPPED requires")));
  assert.ok(result.errors.some((error) => error.includes("Duplicate captured source URL")));
  assert.ok(result.errors.some((error) => error.includes("raw identity/profile field")));
});

test("QA scans exported text for emails/profile links and validates overrides", () => {
  const leaked = runQA(makeRun(), [makeRecord(1, {
    comments: [{ comment_id: "c1", parent_comment_id: null, depth: 0, text: "ping me at a@b.org", reaction_count: null, unavailable: false }],
    captured_top_level_comments: 1
  })]);
  assert.ok(leaked.errors.some((error) => error.includes("email address or Facebook profile URL")));
  const badOverride = runQA(makeRun(), [makeRecord(1, { warning_overrides: [{ warning: "x", note: "" }] })]);
  assert.ok(badOverride.errors.some((error) => error.includes("warning_overrides")));
});

test("captured records without a source need a documented exception", () => {
  const undocumented = makeRecord(1, { source_url: null, post_id: null, source_warning: "No stable post URL was confidently detected." });
  assert.ok(runQA(makeRun(), [undocumented]).errors.some((error) => error.includes("documented exception")));
  const documented = makeRecord(1, {
    source_url: null, post_id: null, source_warning: "No stable post URL was confidently detected.",
    warning_overrides: [{ warning: "No stable post URL or ID was detected.", note: "Shared without permalink", overridden_at: "2026-01-01T00:00:00.000Z" }]
  });
  assert.equal(runQA(makeRun(), [documented]).errors.some((error) => error.includes("documented exception")), false);
});

test("QA accepts records from every recorded extension version and summarises skip bias", () => {
  const run = { ...makeRun(), extension_versions_used: ["1.0.0", "1.0.1"] };
  const records = [
    makeRecord(1),
    makeRecord(2, { extension_version: "1.0.1", status: "SKIPPED", sample_sequence: null, skip_reason: { code: "OFF_TOPIC", note: "" } }),
    makeRecord(3, { extension_version: "1.0.1", sample_sequence: 2 })
  ];
  const result = runQA(run, records);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some((warning) => warning.includes("updated mid-run")));
  assert.deepEqual(result.summary.skip_reason_distribution, { OFF_TOPIC: 1 });
  assert.equal(result.summary.skip_rate, 0.333);
  assert.ok(runQA(makeRun(), records).errors.some((error) => error.includes("not recorded in the run manifest")));
});

test("sample sequence must follow encounter order", () => {
  const records = [makeRecord(1, { sample_sequence: 2 }), makeRecord(2, { sample_sequence: 1 })];
  assert.ok(runQA(makeRun(), records).errors.some((error) => error.includes("follow encounter order")));
});

test("allows explicitly marked media-only capture and enforces OTHER skip notes", () => {
  const mediaRun = runQA(makeRun(), [makeRecord(1, { post_text: "", media_only: true })]);
  assert.equal(mediaRun.errors.some((error) => error.includes("empty without media_only")), false);
  const skipped = makeRecord(1, {
    status: "SKIPPED",
    sample_sequence: null,
    skip_reason: { code: "OTHER", note: "" }
  });
  assert.ok(runQA(makeRun(), [skipped]).errors.some((error) => error.includes("OTHER skip reason requires a note")));
});
