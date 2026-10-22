import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runQA, validateRecords } from "../lib/qa.js";
import { hashText } from "../lib/hash.js";
import { readStoredZip } from "../lib/zip.js";

const input = process.argv[2];
if (!input) {
  console.error("Usage: node tools/validate-export.mjs <run-package.zip|package-folder|dataset.json>");
  process.exitCode = 2;
} else {
  try {
    const files = await loadFiles(input);
    const manifest = files.has("run_manifest.json") ? JSON.parse(files.get("run_manifest.json")) : null;
    if (manifest) {
      const required = [
        "run_manifest.json", "dataset.jsonl", "posts.csv", "comments.csv",
        "ledger.csv", "qa_report.json", "checksums.sha256", "README.txt"
      ];
      for (const name of required) if (!files.has(name)) {
        console.error(`Package file is missing: ${name}`);
        process.exitCode = 1;
      }
      if (process.exitCode) throw new Error("Run package is incomplete.");
    }
    const records = files.has("dataset.jsonl")
      ? parseJsonl(files.get("dataset.jsonl"))
      : JSON.parse(files.get("dataset.json") || "null");
    const final = manifest?.export_type ? manifest.export_type === "FINAL" : Boolean(manifest?.completed_at);
    const qa = manifest ? runQA(manifest, records, { final }) : null;
    const errors = [...(qa?.errors || validateRecords(records).errors)];

    if (files.has("checksums.sha256")) {
      const checkedFiles = new Set();
      for (const line of files.get("checksums.sha256").split(/\r?\n/).filter(Boolean)) {
        const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
        if (!match) {
          errors.push(`Malformed checksum line: ${line}`);
          continue;
        }
        const [expected, filename] = [match[1].toLowerCase(), match[2]];
        checkedFiles.add(filename);
        if (!files.has(filename)) {
          errors.push(`Checksum target is missing: ${filename}`);
          continue;
        }
        const actual = await hashText(files.get(filename));
        if (actual !== expected) errors.push(`Checksum mismatch: ${filename}`);
      }
      for (const name of files.keys()) {
        if (name !== "checksums.sha256" && !checkedFiles.has(name)) errors.push(`Package file is not checksummed: ${name}`);
      }
    } else if (files.has("run_manifest.json")) {
      errors.push("Package is missing checksums.sha256.");
    }
    if (manifest) {
      const allowed = new Set([
        "run_manifest.json", "dataset.jsonl", "posts.csv", "comments.csv",
        "ledger.csv", "qa_report.json", "checksums.sha256", "README.txt", "audit_log.jsonl"
      ]);
      for (const name of files.keys()) if (!allowed.has(name)) errors.push(`Unexpected package file: ${name}`);
    }

    if (files.has("qa_report.json")) {
      const recordedQa = JSON.parse(files.get("qa_report.json"));
      if (recordedQa.status !== (qa?.status || "PASS")) errors.push("Recorded QA report status differs from independently computed QA.");
      if (recordedQa.errors?.length) errors.push(...recordedQa.errors.map((error) => `Recorded QA: ${error}`));
    }
    if (errors.length) {
      console.error(errors.join("\n"));
      process.exitCode = 1;
    } else {
      const summary = qa?.summary;
      console.log(`Valid export: ${records.length} record(s)${manifest ? ` · ${manifest.run_id} · ${final ? "FINAL" : "CHECKPOINT"}` : ""}.`);
      if (summary) {
        console.log(`Captured ${summary.captured_count} · skipped ${summary.skipped_count} · partial threads ${summary.partial_thread_count} · relevance-sorted ${summary.relevance_ranked_count} · overrides ${summary.warning_override_count}`);
        console.log(`Skip reasons: ${JSON.stringify(summary.skip_reason_distribution)}`);
        for (const warning of qa.warnings) console.log(`warning: ${warning}`);
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function loadFiles(path) {
  const absolute = resolve(path);
  const { stat } = await import("node:fs/promises");
  const info = await stat(absolute);
  if (info.isDirectory()) {
    const files = new Map();
    for (const name of [
      "run_manifest.json", "dataset.jsonl", "dataset.json", "posts.csv", "comments.csv",
      "ledger.csv", "qa_report.json", "checksums.sha256", "README.txt", "audit_log.jsonl"
    ]) {
      try { files.set(name, await readFile(resolve(absolute, name), "utf8")); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return files;
  }
  if (absolute.toLowerCase().endsWith(".zip")) return readStoredZip(await readFile(absolute));
  const content = await readFile(absolute, "utf8");
  return new Map([["dataset.json", content]]);
}

function parseJsonl(text) {
  return text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch (error) {
      throw new Error(`Invalid JSONL at line ${index + 1}: ${error.message}`);
    }
  });
}
