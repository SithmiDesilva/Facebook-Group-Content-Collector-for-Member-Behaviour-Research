import test from "node:test";
import assert from "node:assert/strict";
import { createRecord, createRun, SKIP_REASONS, DEFAULT_TARGET_COUNT, validateTargetCount } from "../../lib/schema.js";

globalThis.chrome = { runtime: { getManifest: () => ({ version: "1.0.0" }) } };

test("run targets default to 150 but accept any whole number in range, including typed text", () => {
  const base = { groupCode: "G", groupUrl: "https://www.facebook.com/groups/g/", collectorId: "T", sortLabel: "New" };
  assert.equal(createRun({ ...base, targetCount: 20 }).target_count, 20);
  assert.equal(createRun({ ...base, targetCount: "300" }).target_count, 300);
  assert.equal(createRun({ ...base, targetCount: " 1 " }).target_count, 1);
  assert.deepEqual(createRun(base).target_history, []);
  for (const invalid of [0, -5, 2.5, 10001, "", "abc", "12x", null]) {
    assert.throws(() => createRun({ ...base, targetCount: invalid }), /whole number from 1 to 10000/, `rejects ${invalid}`);
  }
  assert.equal(validateTargetCount("75"), 75);
});

test("creates a versioned default-target run with validated identifiers", () => {
  const run = createRun({
    groupCode: "GF US 01",
    groupUrl: "https://www.facebook.com/groups/example/",
    collectorId: "TM03",
    sortLabel: "Newest first"
  });
  assert.equal(run.group_code, "GF_US_01");
  assert.equal(run.collector_id, "TM03");
  assert.equal(run.target_count, DEFAULT_TARGET_COUNT);
  assert.equal(run.schema_version, "1.0.0");
  assert.throws(() => createRun({ groupCode: "", collectorId: "TM03" }), /required/);
});

test("creates privacy-minimised records and enforces skip reasons", () => {
  const run = createRun({
    groupCode: "G",
    groupUrl: "https://www.facebook.com/groups/g/",
    collectorId: "T",
    sortLabel: "Newest"
  });
  const record = createRecord({
    source_url: "https://www.facebook.com/groups/g/posts/1?ref=share",
    post_id: "1",
    post_text: "  Question\n about product ",
    outbound_links: ["https://example.org/item", "https://www.facebook.com/profile.php?id=secret"],
    comments: [{ author_name: "Must not persist", text: "Useful comment" }],
    captured_at: "not accepted from page"
  }, run, 1, "CAPTURED");
  assert.equal(record.source_url, "https://www.facebook.com/groups/g/posts/1");
  assert.equal(record.post_text, "Question about product");
  assert.deepEqual(record.outbound_links, ["https://example.org/item"]);
  assert.equal(JSON.stringify(record).includes("author_name"), false);
  assert.equal(JSON.stringify(record).includes("Must not persist"), false);
  assert.throws(() => createRecord({ post_text: "note" }, run, 1, "SKIPPED"), /standard skip reason/);
  assert.throws(() => createRecord({ post_text: "note" }, run, 1, "SKIPPED", { code: "OTHER", note: "" }), /requires a note/);
  assert.ok(SKIP_REASONS.includes("INACCESSIBLE_OR_DELETED"));
});

test("rejects email-like collector IDs and records the extension version set", () => {
  assert.throws(() => createRun({
    groupCode: "G", groupUrl: "https://www.facebook.com/groups/g/", collectorId: "person@example.org", sortLabel: "New"
  }), /not an email/);
  const run = createRun({ groupCode: "G", groupUrl: "https://www.facebook.com/groups/g/", collectorId: "TM01", sortLabel: "New" });
  assert.deepEqual(run.extension_versions_used, ["1.0.0"]);
});

test("critical warnings gate captures only, and an override note documents them", () => {
  const run = createRun({ groupCode: "G", groupUrl: "https://www.facebook.com/groups/g/", collectorId: "TM01", sortLabel: "New" });
  const input = {
    post_text: "Text",
    critical_warnings: ["No stable post URL or ID was detected; a documented exception is required."],
    comments: [{ text: "a", depth: 0 }, { text: "b", depth: 1 }],
    captured_top_level_comments: 9
  };
  const skipped = createRecord(input, run, 1, "SKIPPED", { code: "OFF_TOPIC", note: "" });
  assert.deepEqual(skipped.critical_warnings, []);
  assert.ok(skipped.warnings.some((warning) => warning.startsWith("Not critical for SKIPPED")));
  const unresolved = createRecord(input, run, 2, "CAPTURED");
  assert.equal(unresolved.critical_warnings.length, 1);
  assert.equal(unresolved.captured_top_level_comments, 1, "totals are derived from stored comments");
  assert.equal(unresolved.captured_replies, 1);
  const overridden = createRecord(input, run, 3, "CAPTURED", null, null, { overrideNote: "Shared from a page without permalink" });
  assert.deepEqual(overridden.critical_warnings, []);
  assert.equal(overridden.warning_overrides[0].note, "Shared from a page without permalink");
  assert.match(overridden.source_warning, /Collector note: Shared from a page/);
});

test("pseudonymous participant mode is a disabled stub", async () => {
  const { PSEUDONYMOUS_MODE_ENABLED, anonymisationMode, participantPseudonym } = await import("../../lib/pseudonym.js");
  assert.equal(PSEUDONYMOUS_MODE_ENABLED, false);
  assert.equal(anonymisationMode(), "no-author-export");
  assert.equal(await participantPseudonym("profile-ref", "a-project-salt-of-length"), null);
});
