import { mkdir, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { runQA } from "../lib/qa.js";
import { PACKAGE_FILES, REQUIRED_PACKAGE_FILES, toCsv, toJsonl } from "../lib/export.js";
import { ANALYSIS_FORMAT_VERSION, buildAnalysisDataset } from "../lib/analysis.js";
import { hashText } from "../lib/hash.js";
import { textHash } from "../lib/normalize.js";
import { SCHEMA_VERSION } from "../lib/schema.js";
import { readStoredZip } from "../lib/zip.js";

const args = parseArgs(process.argv.slice(2));
if (!args.input || !args.output) {
  console.error("Usage: node tools/merge-runs.mjs --input <validated-run-folder> --output <master-output> [--fail-on-critical-warning]");
  process.exitCode = 2;
} else {
  try {
    const inputDir = resolve(args.input);
    const outputDir = resolve(args.output);
    const packagePaths = await findPackages(inputDir);
    if (!packagePaths.length) throw new Error(`No run packages were found under ${inputDir}.`);
    const accepted = [];
    const rejected = [];
    for (const path of packagePaths) {
      try {
        const { manifest, records, files } = await readPackage(path);
        const problems = await validateChecksums(files);
        const qaReport = files.has("qa_report.json") ? JSON.parse(files.get("qa_report.json")) : null;
        if (!qaReport || qaReport.status !== "PASS" || qaReport.errors?.length) {
          problems.push("qa_report.json is missing or does not report PASS.");
        }
        const qa = runQA(manifest, records, { final: true });
        const { export_type: _exportType, ...run } = manifest;
        const analysis = buildAnalysisDataset(run, records, qa, { final: true });
        if (!files.has("analysis_dataset.json") || files.get("analysis_dataset.json") !== `${JSON.stringify(analysis, null, 2)}\n`) {
          problems.push("analysis_dataset.json is missing, is not a FINAL export, or does not match dataset.jsonl.");
        }
        if (!analysis.completeness.ready_for_analysis) problems.push(...analysis.completeness.not_ready_reasons);
        if (problems.length || qa.status !== "PASS") {
          throw new Error([...new Set([...problems, ...qa.errors])].join("; "));
        }
        accepted.push({ path, manifest, records, qa, analysis });
      } catch (error) {
        rejected.push({ package: basename(path), errors: [error.message] });
      }
    }
    accepted.sort((a, b) => a.manifest.group_code.localeCompare(b.manifest.group_code) ||
      a.manifest.run_id.localeCompare(b.manifest.run_id));

    for (const item of accepted.filter(({ manifest }) => manifest.schema_version !== SCHEMA_VERSION)) {
      rejected.push({ package: basename(item.path), errors: [`Incompatible schema version ${item.manifest.schema_version}; no migration is registered.`] });
    }
    const groupRuns = new Map();
    for (const { manifest, path } of accepted) {
      groupRuns.set(manifest.group_code, [...(groupRuns.get(manifest.group_code) || []), basename(path)]);
    }
    const mergeWarnings = [...groupRuns].filter(([, packages]) => packages.length > 1)
      .map(([groupCode, packages]) => `Group ${groupCode} has ${packages.length} validated runs (${packages.join(", ")}); confirm they cover non-overlapping, pre-assigned windows.`);
    if (rejected.length) {
      // Report problems instead of silently fixing or skipping them; no master files are written.
      await mkdir(outputDir, { recursive: true });
      await writeFile(join(outputDir, "merge_report.json"), `${JSON.stringify({
        schema_version: SCHEMA_VERSION,
        status: "FAIL",
        rejected
      }, null, 2)}\n`, "utf8");
      throw new Error(`Rejected ${rejected.length} package(s); see merge_report.json. ${rejected.map((item) => `${item.package}: ${item.errors.join(", ")}`).join(" | ")}`);
    }
    if (!accepted.length) throw new Error("There are no valid run packages to merge.");

    const posts = accepted.flatMap(({ manifest, records }) => records
      .filter((record) => record.is_current !== false && ["CAPTURED", "RECAPTURED"].includes(record.status))
      .map((record) => ({
        ...record,
        group_code: manifest.group_code,
        collector_id: manifest.collector_id,
        run_id: manifest.run_id,
        schema_version: manifest.schema_version,
        text_hash: textHash(record.post_text)
      })));
    const comments = posts.flatMap((record) => record.comments.map((comment) => ({
      group_code: record.group_code,
      run_id: record.run_id,
      sample_sequence: record.sample_sequence,
      record_id: record.record_id,
      source_url: record.source_url,
      ...comment
    })));
    // Flag (never delete) the same discussion text appearing in more than one group.
    const hashGroups = new Map();
    for (const post of posts.filter((item) => item.text_hash)) {
      const group = hashGroups.get(post.text_hash) || [];
      group.push({ group_code: post.group_code, run_id: post.run_id, record_id: post.record_id, sample_sequence: post.sample_sequence });
      hashGroups.set(post.text_hash, group);
    }
    const crossGroupDuplicates = [...hashGroups.entries()]
      .filter(([, group]) => new Set(group.map((entry) => entry.group_code)).size > 1)
      .map(([text_hash, group]) => ({ text_hash, records: group }));
    const duplicateHashes = new Set(crossGroupDuplicates.map((item) => item.text_hash));
    for (const post of posts) post.cross_group_duplicate = duplicateHashes.has(post.text_hash);
    const summary = accepted.map(({ manifest, records }) => {
      const active = records.filter((record) => record.is_current !== false);
      const captured = active.filter((record) => ["CAPTURED", "RECAPTURED"].includes(record.status))
        .sort((a, b) => a.sample_sequence - b.sample_sequence);
      const dates = captured.map((record) => Date.parse(record.captured_at)).filter(Number.isFinite);
      return {
        group_code: manifest.group_code,
        run_id: manifest.run_id,
        captured: captured.length,
        skipped: active.filter((record) => record.status === "SKIPPED").length,
        comments_captured: captured.reduce((sum, record) => sum + record.comments.length, 0),
        partial_threads: captured.filter((record) => record.partial_thread).length,
        date_start: dates.length ? new Date(Math.min(...dates)).toISOString() : "",
        date_end: dates.length ? new Date(Math.max(...dates)).toISOString() : "",
        post_time_span: `${captured[0]?.post_time_visible || ""} .. ${captured.at(-1)?.post_time_visible || ""}`,
        extension_version: (manifest.extension_versions_used || [manifest.extension_version]).join(" -> "),
        qa_result: "PASS"
      };
    });
    const report = {
      schema_version: SCHEMA_VERSION,
      status: "PASS",
      fail_on_critical_warning: Boolean(args.failOnCriticalWarning),
      warnings: mergeWarnings,
      run_count: accepted.length,
      master_post_count: posts.length,
      master_comment_count: comments.length,
      cross_group_duplicate_count: crossGroupDuplicates.length,
      cross_group_duplicates: crossGroupDuplicates,
      source_packages: accepted.map(({ manifest, path }) => ({ run_id: manifest.run_id, group_code: manifest.group_code, package: basename(path) }))
    };

    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, "master_posts.jsonl"), toJsonl(posts), "utf8");
    await writeFile(join(outputDir, "master_posts.csv"), `${toCsv(posts, [
      "group_code", "run_id", "collector_id", "extension_version", "schema_version", "record_id", "encounter_sequence", "sample_sequence",
      "status", "source_url", "post_id", "post_time_visible", "post_text", "media_only",
      "outbound_links", "reported_comment_count", "captured_top_level_comments", "captured_replies",
      "partial_thread", "collapsed_controls_detected", "detected_comment_sort", "parser_strategies",
      "content_hash", "text_hash", "cross_group_duplicate", "captured_at"
    ])}\r\n`, "utf8");
    await writeFile(join(outputDir, "master_comments.csv"), `${toCsv(comments, [
      "group_code", "run_id", "sample_sequence", "record_id", "source_url", "comment_id", "parent_comment_id", "depth", "text", "reaction_count", "unavailable"
    ])}\r\n`, "utf8");
    await writeFile(join(outputDir, "master_group_summary.csv"), `${toCsv(summary, [
      "group_code", "run_id", "captured", "skipped", "comments_captured", "partial_threads", "date_start", "date_end", "post_time_span", "extension_version", "qa_result"
    ])}\r\n`, "utf8");
    await writeFile(join(outputDir, "merge_report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

    // Analysis-ready JSON: one verified file per group, plus all groups in one document.
    await mkdir(join(outputDir, "analysis"), { recursive: true });
    const groupFiles = [];
    for (const { manifest, analysis } of accepted) {
      for (const post of analysis.posts) post.cross_group_duplicate = duplicateHashes.has(textHash(post.post_text));
      const file = `analysis/${safeName(manifest.group_code)}__${safeName(manifest.run_id)}.json`;
      await writeFile(join(outputDir, file), `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
      groupFiles.push({ group_code: manifest.group_code, run_id: manifest.run_id, file, ready_for_analysis: analysis.completeness.ready_for_analysis });
    }
    await writeFile(join(outputDir, "master_analysis.json"), `${JSON.stringify({
      format: "tillit-master-analysis",
      format_version: ANALYSIS_FORMAT_VERSION,
      all_groups_ready: groupFiles.every((item) => item.ready_for_analysis),
      group_count: accepted.length,
      post_count: posts.length,
      groups_index: groupFiles,
      cross_group_duplicates: crossGroupDuplicates,
      merge_warnings: mergeWarnings,
      groups: accepted.map(({ analysis }) => analysis)
    }, null, 2)}\n`, "utf8");
    console.log(`Merged ${accepted.length} validated run(s): ${posts.length} posts, ${comments.length} comments, ${crossGroupDuplicates.length} cross-group duplicate hash group(s).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

function parseArgs(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === "--input") result.input = values[++index];
    if (values[index] === "--output") result.output = values[++index];
    if (values[index] === "--fail-on-critical-warning") result.failOnCriticalWarning = true;
  }
  return result;
}

async function findPackages(root) {
  const info = await stat(root);
  if (info.isFile()) return [root];
  const found = [];
  const rootEntries = await readdir(root, { withFileTypes: true });
  if (rootEntries.some((entry) => entry.name === "run_manifest.json") &&
      rootEntries.some((entry) => entry.name === "dataset.jsonl")) return [root];
  for (const entry of rootEntries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const files = await readdir(path);
      if (files.includes("run_manifest.json") || files.includes("dataset.jsonl")) found.push(path);
      else found.push(...await findPackages(path));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".zip")) {
      found.push(path);
    }
  }
  return found.sort();
}

async function readPackage(path) {
  let files;
  if ((await stat(path)).isDirectory()) {
    files = new Map();
    for (const name of PACKAGE_FILES) {
      try {
        files.set(name, await readFile(join(path, name), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  } else {
    files = readStoredZip(await readFile(path));
  }
  const manifest = JSON.parse(files.get("run_manifest.json") || "null");
  if (!manifest) throw new Error("run_manifest.json is missing.");
  const text = files.get("dataset.jsonl");
  if (!text) throw new Error("dataset.jsonl is missing.");
  const records = text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch (error) {
      throw new Error(`Invalid dataset.jsonl line ${index + 1}: ${error.message}`);
    }
  });
  return { manifest, records, files };
}

async function validateChecksums(files) {
  const checksumText = files.get("checksums.sha256");
  if (!checksumText) return ["checksums.sha256 is missing."];
  const errors = [];
  const checkedFiles = new Set();
  for (const line of checksumText.split(/\r?\n/).filter(Boolean)) {
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match || !files.has(match[2])) {
      errors.push(`Invalid checksum entry: ${line}`);
      continue;
    }
    checkedFiles.add(match[2]);
    if (await hashText(files.get(match[2])) !== match[1].toLowerCase()) errors.push(`Checksum mismatch: ${match[2]}`);
  }
  const allowed = new Set(PACKAGE_FILES);
  for (const name of REQUIRED_PACKAGE_FILES) if (!files.has(name)) errors.push(`Package file is missing: ${name}`);
  for (const name of files.keys()) {
    if (!allowed.has(name)) errors.push(`Unexpected package file: ${name}`);
    if (name !== "checksums.sha256" && !checkedFiles.has(name)) errors.push(`Package file is not checksummed: ${name}`);
  }
  return errors;
}

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, "_");
}
