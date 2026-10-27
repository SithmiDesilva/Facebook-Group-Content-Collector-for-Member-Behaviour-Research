import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { buildRunPackage } from "../../lib/export.js";
import { SCHEMA_VERSION, DEFAULT_TARGET_COUNT } from "../../lib/schema.js";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readStoredZip } from "../../lib/zip.js";
import { hashText } from "../../lib/hash.js";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const node = process.execPath;

function finalRun(groupCode = "GF_US_01", runId = "2026-01-01_GF_US_01_TM03") {
  return {
    schema_version: SCHEMA_VERSION,
    extension_version: "1.0.0",
    run_id: runId,
    group_code: groupCode,
    group_url: `https://www.facebook.com/groups/${groupCode}/`,
    collector_id: "TM03",
    target_count: DEFAULT_TARGET_COUNT,
    post_order_label: "Newest posts first",
    started_at: "2026-01-01T00:00:00.000Z",
    first_encounter_url: "https://www.facebook.com/groups/example/posts/1/",
    first_encountered_at: "2026-01-01T00:01:00.000Z",
    completed_at: "2026-01-02T00:00:00.000Z",
    encounter_count: DEFAULT_TARGET_COUNT,
    captured_count: DEFAULT_TARGET_COUNT,
    skipped_count: 0,
    review_count: 0,
    duplicate_count: 0,
    partial_thread_count: 0,
    warnings_summary: []
  };
}

function makeRecords(groupCode, runId) {
  return Array.from({ length: DEFAULT_TARGET_COUNT }, (_, index) => ({
    record_id: `${groupCode}-record-${index + 1}`,
    run_id: runId,
    group_code: groupCode,
    collector_id: "TM03",
    extension_version: "1.0.0",
    encounter_sequence: index + 1,
    sample_sequence: index + 1,
    status: "CAPTURED",
    skip_reason: null,
    source_url: `https://www.facebook.com/groups/${groupCode}/posts/${index + 1}/`,
    source_warning: null,
    post_id: String(index + 1),
    post_time_visible: "2h",
    post_text: `Sanitised research post ${index + 1}`,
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
    parser_strategies: ["fixture"],
    content_hash: `hash-${index + 1}`,
    captured_at: "2026-01-01T00:01:00.000Z",
    revision_of: null,
    is_current: true,
    anonymisation_mode: "no-author-export"
  }));
}

test("validates and deterministically merges final ZIPs while flagging cross-group duplicates", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tillit-tools-"));
  try {
    const incoming = join(temporary, "validated");
    const output = join(temporary, "master");
    const outputAgain = join(temporary, "master-again");
    await mkdir(incoming);
    const groups = [
      ["GF_US_01", "run-gf"],
      ["VEGAN_US_01", "run-vegan"]
    ];
    for (const [groupCode, runId] of groups) {
      const run = finalRun(groupCode, runId);
      const { zip } = await buildRunPackage(run, makeRecords(groupCode, runId), [], { final: true });
      await writeFile(join(incoming, `${groupCode}.zip`), zip);
    }
    const originalPackages = await Promise.all(groups.map(([groupCode]) => readFile(join(incoming, `${groupCode}.zip`))));

    const validation = spawnSync(node, [join(repo, "tools", "validate-export.mjs"), join(incoming, "GF_US_01.zip")], { encoding: "utf8" });
    assert.equal(validation.status, 0, validation.stderr || validation.stdout);

    for (const target of [output, outputAgain]) {
      const merge = spawnSync(node, [
        join(repo, "tools", "merge-runs.mjs"),
        "--input", incoming,
        "--output", target,
        "--fail-on-critical-warning"
      ], { encoding: "utf8" });
      assert.equal(merge.status, 0, merge.stderr || merge.stdout);
    }
    for (const [index, [groupCode]] of groups.entries()) {
      assert.deepEqual(await readFile(join(incoming, `${groupCode}.zip`)), originalPackages[index]);
    }
    const report = JSON.parse(await readFile(join(output, "merge_report.json"), "utf8"));
    assert.equal(report.master_post_count, DEFAULT_TARGET_COUNT * 2);
    assert.equal(report.run_count, 2);
    assert.equal(report.cross_group_duplicate_count, DEFAULT_TARGET_COUNT);
    assert.ok(report.source_packages[0].package === "GF_US_01.zip");
    for (const filename of [
      "master_posts.jsonl", "master_posts.csv", "master_comments.csv",
      "master_group_summary.csv", "merge_report.json"
    ]) {
      assert.deepEqual(await readFile(join(output, filename)), await readFile(join(outputAgain, filename)));
    }
    assert.equal((await readFile(join(output, "master_posts.jsonl"), "utf8")).trim().split("\n").length, DEFAULT_TARGET_COUNT * 2);
    assert.equal(JSON.parse((await readFile(join(output, "master_posts.jsonl"), "utf8")).split("\n")[0]).cross_group_duplicate, true);

    const groupAnalysis = JSON.parse(await readFile(join(output, "analysis", "GF_US_01__run-gf.json"), "utf8"));
    assert.equal(groupAnalysis.completeness.ready_for_analysis, true);
    assert.deepEqual(groupAnalysis.completeness.not_ready_reasons, []);
    assert.equal(groupAnalysis.posts.length, DEFAULT_TARGET_COUNT);
    assert.deepEqual(groupAnalysis.posts.map((post) => post.sample_sequence), Array.from({ length: DEFAULT_TARGET_COUNT }, (_, index) => index + 1));
    const master = JSON.parse(await readFile(join(output, "master_analysis.json"), "utf8"));
    assert.equal(master.all_groups_ready, true);
    assert.equal(master.groups.length, 2);
    assert.equal(master.groups_index[1].file, "analysis/VEGAN_US_01__run-vegan.json");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("merge refuses checkpoint/incomplete packages and writes a FAIL report instead of master files", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tillit-reject-"));
  try {
    const incoming = join(temporary, "validated");
    const output = join(temporary, "master");
    await mkdir(incoming);
    const run = { ...finalRun("GF_US_01", "run-partial"), completed_at: null, encounter_count: 149, captured_count: 149 };
    const { zip } = await buildRunPackage(run, makeRecords("GF_US_01", "run-partial").slice(0, 149), [], { final: false });
    await writeFile(join(incoming, "partial.zip"), zip);
    const merge = spawnSync(node, [join(repo, "tools", "merge-runs.mjs"), "--input", incoming, "--output", output], { encoding: "utf8" });
    assert.equal(merge.status, 1);
    const report = JSON.parse(await readFile(join(output, "merge_report.json"), "utf8"));
    assert.equal(report.status, "FAIL");
    assert.ok(report.rejected[0].errors[0].includes("exactly 150"));
    await assert.rejects(readFile(join(output, "master_posts.jsonl")));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("validator detects files edited after export", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tillit-tamper-"));
  try {
    const run = finalRun();
    const { files } = await buildRunPackage(run, makeRecords("GF_US_01", run.run_id), [], { final: true });
    for (const [name, content] of Object.entries(files)) await writeFile(join(temporary, name), content);
    const valid = spawnSync(node, [join(repo, "tools", "validate-export.mjs"), temporary], { encoding: "utf8" });
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /FINAL/);
    await writeFile(join(temporary, "posts.csv"), `${files["posts.csv"]}"edited"\r\n`);
    const tampered = spawnSync(node, [join(repo, "tools", "validate-export.mjs"), temporary], { encoding: "utf8" });
    assert.equal(tampered.status, 1);
    assert.match(tampered.stderr, /Checksum mismatch: posts\.csv/);
    assert.match(valid.stdout, /ready_for_analysis=true/);

    // Editing the analysis file (even with a recomputed checksum) is caught by rebuilding it from dataset.jsonl.
    await writeFile(join(temporary, "posts.csv"), files["posts.csv"]);
    const analysis = JSON.parse(files["analysis_dataset.json"]);
    analysis.posts.pop();
    const edited = `${JSON.stringify(analysis, null, 2)}\n`;
    await writeFile(join(temporary, "analysis_dataset.json"), edited);
    const checksums = files["checksums.sha256"].replace(/^[a-f0-9]{64}(?=  analysis_dataset\.json)/m, await hashText(edited));
    await writeFile(join(temporary, "checksums.sha256"), checksums);
    const forged = spawnSync(node, [join(repo, "tools", "validate-export.mjs"), temporary], { encoding: "utf8" });
    assert.equal(forged.status, 1);
    assert.match(forged.stderr, /analysis_dataset\.json does not match/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("release build packages only extension source with a matching SHA-256", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tillit-release-"));
  try {
    const build = spawnSync(node, [join(repo, "tools", "build-release.mjs"), "--output", temporary], { encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    const version = JSON.parse(await readFile(join(repo, "manifest.json"), "utf8")).version;
    const name = `tillit-fb-research-collector-v${version}.zip`;
    const zip = await readFile(join(temporary, name));
    const files = readStoredZip(zip);
    assert.ok(files.has("manifest.json") && files.has("content/extractor.js") && files.has("sidepanel/sidepanel.js"));
    assert.equal([...files.keys()].some((file) => /^(tests|node_modules|tools)\//.test(file)), false);
    const [digest] = (await readFile(join(temporary, `${name}.sha256`), "utf8")).split(/\s+/);
    assert.equal(createHash("sha256").update(zip).digest("hex"), digest);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
