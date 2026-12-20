import test from "node:test";
import assert from "node:assert/strict";
import { toCsv, toJsonl, buildRunPackage, packageFilename } from "../../lib/export.js";
import { readStoredZip } from "../../lib/zip.js";
import { hashText } from "../../lib/hash.js";
import { SCHEMA_VERSION, DEFAULT_TARGET_COUNT } from "../../lib/schema.js";

const record = {
  record_id: "record-1",
  run_id: "run-1",
  group_code: "GF_US_01",
  collector_id: "TM03",
  extension_version: "1.0.0",
  encounter_sequence: 1,
  sample_sequence: 1,
  status: "CAPTURED",
  skip_reason: null,
  source_url: "https://www.facebook.com/groups/g/posts/1",
  source_warning: null,
  post_id: "1",
  post_time_visible: "2h",
  post_text: 'say "hi", please',
  media_only: false,
  outbound_links: [],
  reported_comment_count: 1,
  captured_top_level_comments: 1,
  captured_replies: 0,
  comments: [{ comment_id: "c1", parent_comment_id: null, depth: 0, text: "text, with comma", reaction_count: null, unavailable: false }],
  collapsed_controls_detected: 0,
  body_see_more_detected: false,
  detected_comment_sort: "All comments",
  partial_thread: false,
  warnings: [],
  critical_warnings: [],
  parser_strategies: ["test-fixture"],
  content_hash: "abc",
  captured_at: "2026-01-01T00:00:00.000Z",
  revision_of: null,
  is_current: true,
  anonymisation_mode: "no-author-export"
};

test("exports escaped CSV and canonical JSONL", () => {
  assert.equal(toCsv([{ id: "1", value: 'say "hi", now' }], ["id", "value"]),
    'id,value\r\n"1","say ""hi"", now"');
  assert.equal(toJsonl([record]).trim().split("\n").length, 1);
});

test("builds a ZIP package with required files and valid SHA-256 checksums", async () => {
  const run = {
    schema_version: SCHEMA_VERSION,
    extension_version: "1.0.0",
    run_id: "run-1",
    group_code: "GF_US_01",
    group_url: "https://www.facebook.com/groups/g",
    collector_id: "TM03",
    target_count: DEFAULT_TARGET_COUNT,
    post_order_label: "Newest first",
    started_at: "2026-01-01T00:00:00.000Z",
    completed_at: null,
    encounter_count: 1,
    captured_count: 1,
    skipped_count: 0,
    review_count: 0,
    duplicate_count: 0,
    partial_thread_count: 0,
    warnings_summary: []
  };
  const { zip } = await buildRunPackage(run, [record], [], { final: false });
  const files = readStoredZip(zip);
  for (const name of ["run_manifest.json", "dataset.jsonl", "posts.csv", "comments.csv", "ledger.csv", "qa_report.json", "checksums.sha256", "README.txt"]) {
    assert.ok(files.has(name), `${name} exists`);
  }
  for (const line of files.get("checksums.sha256").trim().split("\n")) {
    const [expected, filename] = line.split(/\s{2}/);
    assert.equal(await hashText(files.get(filename)), expected);
  }
  assert.equal(files.get("qa_report.json").includes('"status": "PASS"'), true);
});

test("names checkpoints distinctly and documents exceptions in README.txt", async () => {
  const run = {
    schema_version: SCHEMA_VERSION, extension_version: "1.0.0", extension_versions_used: ["1.0.0"],
    run_id: "run-1", group_code: "GF_US_01", collector_id: "TM03", target_count: DEFAULT_TARGET_COUNT,
    post_order_label: "New posts", started_at: "2026-09-30T08:00:00.000Z", completed_at: null,
    encounter_count: 1, captured_count: 25, skipped_count: 0, review_count: 0, duplicate_count: 0
  };
  assert.equal(packageFilename(run), "TILLIT_FB_GF_US_01_TM03_20260930_v1.0.0.zip");
  assert.equal(packageFilename(run, { checkpoint: true }), "TILLIT_FB_GF_US_01_TM03_20260930_v1.0.0_CHECKPOINT_025.zip");
  const overridden = {
    ...record, partial_thread: true,
    warning_overrides: [{ warning: "Post body text may be truncated.", note: "No See more offered", overridden_at: record.captured_at }]
  };
  const { files } = await buildRunPackage(run, [overridden], [], { final: false });
  assert.equal(JSON.parse(files["run_manifest.json"]).export_type, "CHECKPOINT");
  assert.match(files["README.txt"], /Sample #1: Post body text may be truncated\. Collector note: No See more offered/);
  assert.match(files["README.txt"], /partial thread/);
});

test("analysis_dataset.json nests comment threads and reports checkpoint packages as not ready", async () => {
  const run = {
    schema_version: SCHEMA_VERSION, extension_version: "1.0.0", run_id: "run-1", group_code: "GF_US_01",
    group_url: "https://www.facebook.com/groups/g", collector_id: "TM03", target_count: DEFAULT_TARGET_COUNT,
    post_order_label: "New posts", started_at: "2026-01-01T00:00:00.000Z", completed_at: null,
    encounter_count: 2, captured_count: 1, skipped_count: 1, review_count: 0, duplicate_count: 0
  };
  const threaded = {
    ...record,
    captured_top_level_comments: 1,
    captured_replies: 1,
    comments: [
      { comment_id: "c1", parent_comment_id: null, depth: 0, text: "Top", reaction_count: 2, unavailable: false },
      { comment_id: "c2", parent_comment_id: "c1", depth: 1, text: "Reply", reaction_count: null, unavailable: false }
    ]
  };
  const skipped = {
    ...record, record_id: "record-2", encounter_sequence: 2, sample_sequence: null, status: "SKIPPED",
    skip_reason: { code: "OFF_TOPIC", note: "" }, source_url: "https://www.facebook.com/groups/g/posts/2", post_id: "2",
    comments: [], captured_top_level_comments: 0, content_hash: "def"
  };
  const { files } = await buildRunPackage(run, [threaded, skipped], [], { final: false });
  const analysis = JSON.parse(files["analysis_dataset.json"]);
  assert.equal(analysis.format, "tillit-analysis-dataset");
  assert.equal(analysis.run.export_type, "CHECKPOINT");
  assert.equal(analysis.completeness.ready_for_analysis, false);
  assert.ok(analysis.completeness.not_ready_reasons.some((reason) => reason.includes("CHECKPOINT")));
  assert.equal(analysis.completeness.captured_count, 1);
  assert.deepEqual(analysis.completeness.skip_reason_distribution, { OFF_TOPIC: 1 });
  assert.deepEqual(analysis.sampling.ledger.map((entry) => entry.status), ["CAPTURED", "SKIPPED"]);
  assert.equal(analysis.posts.length, 1, "only captured posts are analysed");
  assert.equal(analysis.posts[0].comments[0].replies[0].text, "Reply");
  assert.equal(analysis.posts[0].thread.comment_sort, "All comments");
  assert.ok(files["checksums.sha256"].includes("analysis_dataset.json"));
});

test("rejects ZIP data without readable archive entries", () => {
  assert.throws(() => readStoredZip(new Uint8Array()), /No readable ZIP entries/);
});
