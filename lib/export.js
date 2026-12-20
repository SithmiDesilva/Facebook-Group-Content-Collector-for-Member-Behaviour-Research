import { buildAnalysisDataset } from "./analysis.js";
import { hashText } from "./hash.js";
import { runQA } from "./qa.js";
import { createZip } from "./zip.js";

export const PACKAGE_FILES = [
  "run_manifest.json", "dataset.jsonl", "posts.csv", "comments.csv", "ledger.csv",
  "qa_report.json", "checksums.sha256", "README.txt", "audit_log.jsonl", "analysis_dataset.json"
];
// Files every package must contain (audit_log.jsonl is optional for packages from older builds).
export const REQUIRED_PACKAGE_FILES = PACKAGE_FILES.filter((name) => name !== "audit_log.jsonl");
export const POST_FIELDS = [
  "run_id", "group_code", "collector_id", "extension_version", "record_id", "encounter_sequence", "sample_sequence",
  "status", "source_url", "post_id", "post_time_visible", "post_text", "media_only",
  "outbound_links", "reported_comment_count", "captured_top_level_comments", "captured_replies",
  "partial_thread", "collapsed_controls_detected", "body_see_more_detected", "detected_comment_sort",
  "warnings", "warning_overrides", "parser_strategies", "content_hash", "captured_at", "revision_of", "anonymisation_mode"
];
const LEDGER_FIELDS = [
  "run_id", "record_id", "encounter_sequence", "sample_sequence", "status", "skip_reason",
  "source_url", "source_warning", "post_id", "post_time_visible", "captured_at", "warnings", "critical_warnings",
  "warning_overrides", "correction_note", "revision_of", "is_current"
];
export const COMMENT_FIELDS = [
  "run_id", "record_id", "sample_sequence", "source_url", "comment_id", "parent_comment_id",
  "depth", "text", "reaction_count", "unavailable"
];

export function toJson(records) {
  return JSON.stringify(records, null, 2);
}

export function toJsonl(records) {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");
}

export function toCsv(records, fields = POST_FIELDS) {
  return [fields.join(","), ...records.map((record) => fields.map((field) => csvValue(record[field])).join(","))].join("\r\n");
}

export async function buildRunPackage(run, records, audit = [], { final = false } = {}) {
  const orderedRecords = [...records].sort((a, b) =>
    a.encounter_sequence - b.encounter_sequence ||
    String(a.captured_at).localeCompare(String(b.captured_at)) ||
    a.record_id.localeCompare(b.record_id)
  );
  const qa = runQA(run, orderedRecords, { final });
  const currentCaptured = orderedRecords.filter((record) => record.is_current && ["CAPTURED", "RECAPTURED"].includes(record.status))
    .sort((a, b) => a.sample_sequence - b.sample_sequence);
  const comments = currentCaptured.flatMap((record) => record.comments.map((comment) => ({
    run_id: record.run_id,
    record_id: record.record_id,
    sample_sequence: record.sample_sequence,
    source_url: record.source_url,
    ...comment
  })));
  const orderedAudit = [...audit].sort((a, b) =>
    String(a.occurred_at).localeCompare(String(b.occurred_at)) ||
    String(a.audit_id).localeCompare(String(b.audit_id))
  );
  const manifest = { ...run, export_type: final ? "FINAL" : "CHECKPOINT" };
  const files = {
    "run_manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "dataset.jsonl": toJsonl(orderedRecords),
    "posts.csv": `${toCsv(currentCaptured)}\r\n`,
    "comments.csv": `${toCsv(comments, COMMENT_FIELDS)}\r\n`,
    "ledger.csv": `${toCsv(orderedRecords, LEDGER_FIELDS)}\r\n`,
    "qa_report.json": `${JSON.stringify(qa, null, 2)}\n`,
    "audit_log.jsonl": toJsonl(orderedAudit),
    "analysis_dataset.json": `${JSON.stringify(buildAnalysisDataset(run, orderedRecords, qa, { final }), null, 2)}\n`,
    "README.txt": readme(manifest, orderedRecords, qa)
  };
  const checksums = [];
  for (const [name, content] of Object.entries(files)) {
    checksums.push(`${await hashText(content)}  ${name}`);
  }
  files["checksums.sha256"] = `${checksums.join("\n")}\n`;
  return { files, qa, zip: createZip(files) };
}

function readme(run, records, qa) {
  const current = records.filter((record) => record.is_current);
  const captured = current.filter((record) => ["CAPTURED", "RECAPTURED"].includes(record.status));
  const exceptions = [];
  for (const record of captured) {
    for (const override of record.warning_overrides || []) {
      exceptions.push(`- Sample #${record.sample_sequence}: ${override.warning} Collector note: ${override.note}`);
    }
    if (record.partial_thread) {
      exceptions.push(`- Sample #${record.sample_sequence}: partial thread (${record.comments.length} loaded, ${record.reported_comment_count ?? "unknown"} reported).`);
    }
  }
  for (const record of records.filter((item) => item.correction_note)) {
    exceptions.push(`- Encounter ${record.encounter_sequence}: corrected to ${record.status}. Reason: ${record.correction_note}`);
  }
  const versions = run.extension_versions_used || [run.extension_version];
  if (versions.length > 1) exceptions.push(`- Extension updated mid-run: ${versions.join(" -> ")}.`);
  return [
    "TilliT Facebook Group Research Collector export",
    `Package type: ${run.export_type}`,
    `Run: ${run.run_id}`,
    `Group: ${run.group_code}`,
    `Collector: ${run.collector_id}`,
    `Post order (as shown in Facebook): ${run.post_order_label}`,
    `Started: ${run.started_at}`,
    `Completed: ${run.completed_at || "not finalised"}`,
    `Schema: ${run.schema_version}`,
    `Extension: ${versions.join(", ")}`,
    `QA status: ${qa.status} (${qa.errors.length} error(s), ${qa.warnings.length} warning(s))`,
    `Encountered: ${run.encounter_count} · Captured: ${captured.length}/${run.target_count} · Skipped: ${run.skipped_count} · Needs review: ${run.review_count} · Duplicates blocked: ${run.duplicate_count || 0}`,
    "",
    "Files",
    "- run_manifest.json: run identity, target, sort label, versions, timestamps and totals.",
    "- dataset.jsonl: canonical record of every encountered post and every revision (one JSON object per line).",
    "- posts.csv: current captured substantive posts, ordered by sample_sequence.",
    "- comments.csv: one row per loaded comment/reply of current captured posts, linked by record_id and parent_comment_id.",
    "- ledger.csv: every encounter and revision in order, with status and skip reasons.",
    "- qa_report.json: automatic validation result, warnings and completeness summary.",
    "- audit_log.jsonl: every status action, undo, correction, duplicate block, checkpoint and version change.",
    "- analysis_dataset.json: single JSON for analysis/AI: completeness verdict (ready_for_analysis), sampling ledger,",
    "  and the current captured posts with comment threads nested as trees.",
    "- checksums.sha256: SHA-256 of every other file. Do not edit files inside this package.",
    "",
    "Known exceptions",
    ...(exceptions.length ? exceptions : ["- None recorded."]),
    "",
    "Privacy: standard mode (no-author-export). Author names, profile URLs/images and user IDs are not collected;",
    "emails, phone numbers and profile links typed into discussion text are replaced with placeholders.",
    "The package contains locally captured, human-reviewed content. The extension does not fetch remote data.",
    "Verify permission and apply your organisation's retention policy before sharing this package."
  ].join("\n") + "\n";
}

export function packageFilename(run, { checkpoint = false } = {}) {
  const date = String(run.started_at || new Date().toISOString()).slice(0, 10).replace(/-/g, "");
  const suffix = checkpoint ? `_CHECKPOINT_${String(run.captured_count || 0).padStart(3, "0")}` : "";
  return `TILLIT_FB_${safePart(run.group_code)}_${safePart(run.collector_id)}_${date}_v${safePart(run.extension_version)}${suffix}.zip`;
}

function csvValue(value) {
  const text = value == null ? "" : Array.isArray(value) || typeof value === "object" ? JSON.stringify(value) : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function safePart(value) {
  return String(value || "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
}
