import { contentHash, normalizeText, redactIdentifiers } from "./normalize.js";
import { anonymisationMode } from "./pseudonym.js";

export const SCHEMA_VERSION = "1.0.0";
// The target is configurable per run (and adjustable mid-run); 150 is the guide's default sampling rule.
export const DEFAULT_TARGET_COUNT = 150;
export const MIN_TARGET_COUNT = 1;
export const MAX_TARGET_COUNT = 10000;
export const CHECKPOINT_INTERVAL = 25;
export const RECORD_STATUSES = ["CAPTURED", "SKIPPED", "NEEDS_REVIEW", "RECAPTURED"];
export const CAPTURE_STATUSES = ["CAPTURED", "RECAPTURED"];
export const SKIP_REASONS = [
  "ADMIN_HOUSEKEEPING",
  "SPAM_OR_SCAM",
  "DUPLICATE_OR_REPOST",
  "OFF_TOPIC",
  "NO_SUBSTANTIVE_CONTENT",
  "INACCESSIBLE_OR_DELETED",
  "OTHER"
];

const now = () => new Date().toISOString();
const cleanCode = (value) => String(value || "").trim().replace(/[^A-Za-z0-9_-]/g, "_");

export function currentExtensionVersion(fallback = "") {
  return globalThis.chrome?.runtime?.getManifest?.().version || fallback;
}

export function validateTargetCount(value) {
  const target = typeof value === "string" && value.trim() ? Number(value.trim()) : value;
  if (!Number.isInteger(target) || target < MIN_TARGET_COUNT || target > MAX_TARGET_COUNT) {
    throw new TypeError(`Target must be a whole number from ${MIN_TARGET_COUNT} to ${MAX_TARGET_COUNT}.`);
  }
  return target;
}

export function createRun({ groupCode, groupUrl, collectorId, sortLabel, targetCount = DEFAULT_TARGET_COUNT }) {
  if (String(collectorId || "").includes("@")) {
    throw new TypeError("Use the internal collector code (for example TM03), not an email address.");
  }
  const group = cleanCode(groupCode);
  const collector = cleanCode(collectorId);
  if (!group || !collector) throw new TypeError("Group code and collector ID are required.");
  const target = validateTargetCount(targetCount);
  if (!groupUrl || !/^https:\/\/(www\.)?facebook\.com\//i.test(groupUrl)) {
    throw new TypeError("Group URL must be an HTTPS Facebook URL.");
  }
  if (!normalizeText(sortLabel)) throw new TypeError("A visible Facebook post-order label is required.");

  const startedAt = now();
  const version = currentExtensionVersion();
  return {
    schema_version: SCHEMA_VERSION,
    extension_version: version,
    extension_versions_used: [version],
    run_id: `${startedAt.slice(0, 10)}_${group}_${collector}_${crypto.randomUUID().slice(0, 8)}`,
    group_code: group,
    group_url: groupUrl || "",
    collector_id: collector,
    target_count: target,
    target_history: [],
    post_order_label: normalizeText(sortLabel),
    started_at: startedAt,
    first_encounter_url: null,
    first_encountered_at: null,
    completed_at: null,
    encounter_count: 0,
    captured_count: 0,
    skipped_count: 0,
    review_count: 0,
    duplicate_count: 0,
    partial_thread_count: 0,
    warnings_summary: []
  };
}

export function createRecord(input, run, sequence, status, skipReason = null, revisionOf = null, { overrideNote = "" } = {}) {
  if (!input || typeof input !== "object") throw new TypeError("A current post capture is required.");
  if (!RECORD_STATUSES.includes(status)) throw new TypeError(`Unsupported record status: ${status}`);
  if (!Number.isInteger(sequence) || sequence < 1) throw new TypeError("Encounter sequence must be positive.");
  if (status === "SKIPPED" && (!skipReason || !SKIP_REASONS.includes(skipReason.code))) {
    throw new TypeError("A standard skip reason is required.");
  }
  if (skipReason?.code === "OTHER" && !normalizeText(skipReason.note)) {
    throw new TypeError("OTHER skip reason requires a note.");
  }

  const redactedPost = redactIdentifiers(normalizeText(input.post_text));
  const text = redactedPost.text;
  const comments = sanitizeComments(input.comments);
  const redactionCount = redactedPost.count + comments.redactions;
  const sourceUrl = normalizeSourceUrl(input.source_url);
  const hash = contentHash(text, sourceUrl, input.post_id);
  const note = normalizeText(overrideNote);
  const isCapture = CAPTURE_STATUSES.includes(status);
  const warnings = cleanList(input.warnings);
  let criticalWarnings = cleanList(input.critical_warnings);
  let overrides = [];
  if (!isCapture) {
    // Critical parser warnings only gate captured sample items; for skips/reviews they stay as plain warnings.
    warnings.push(...criticalWarnings.map((warning) => `Not critical for ${status}: ${warning}`));
    criticalWarnings = [];
  } else if (criticalWarnings.length && note) {
    const overriddenAt = now();
    overrides = criticalWarnings.map((warning) => ({ warning, note, overridden_at: overriddenAt }));
    criticalWarnings = [];
  }
  if (redactionCount) warnings.push(`${redactionCount} direct identifier(s) were removed from discussion text.`);
  return {
    record_id: crypto.randomUUID(),
    run_id: run.run_id,
    group_code: run.group_code,
    collector_id: run.collector_id,
    extension_version: currentExtensionVersion(run.extension_version),
    encounter_sequence: sequence,
    sample_sequence: null,
    status,
    duplicate_of: null,
    skip_reason: skipReason ? { code: skipReason.code, note: normalizeText(skipReason.note) } : null,
    source_url: sourceUrl,
    source_warning: sourceUrl ? null
      : `No stable post URL was confidently detected.${note && isCapture ? ` Collector note: ${note}` : ""}`,
    post_id: normalizeText(input.post_id) || null,
    post_time_visible: normalizeText(input.post_time_visible) || null,
    post_text: text,
    media_only: Boolean(input.media_only),
    outbound_links: sanitizeLinks(input.outbound_links),
    reported_comment_count: nonnegativeIntegerOrNull(input.reported_comment_count),
    captured_top_level_comments: comments.list.filter((comment) => comment.depth === 0).length,
    captured_replies: comments.list.filter((comment) => comment.depth > 0).length,
    comments: comments.list,
    collapsed_controls_detected: nonnegativeInteger(input.collapsed_controls_detected),
    body_see_more_detected: Boolean(input.body_see_more_detected),
    detected_comment_sort: normalizeText(input.detected_comment_sort) || null,
    partial_thread: Boolean(input.partial_thread),
    warnings,
    critical_warnings: criticalWarnings,
    warning_overrides: overrides,
    redactions_applied: redactionCount,
    parser_strategies: cleanList(input.parser_strategies),
    content_hash: hash,
    captured_at: now(),
    revision_of: revisionOf,
    is_current: true,
    anonymisation_mode: anonymisationMode()
  };
}

function cleanList(values) {
  return Array.isArray(values) ? [...new Set(values.map(normalizeText).filter(Boolean))] : [];
}

export function normalizeSourceUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value), "https://www.facebook.com");
    if (url.protocol !== "https:" || !/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (!["story_fbid", "id"].includes(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return null;
  }
}

function nonnegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function nonnegativeIntegerOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function sanitizeLinks(links) {
  if (!Array.isArray(links)) return [];
  return [...new Set(links.filter((value) => typeof value === "string").map((value) => {
    try {
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol) || /(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      return url.href;
    } catch {
      return null;
    }
  }).filter(Boolean))];
}

// Whitelists comment fields, so author-like properties from the page can never be persisted.
function sanitizeComments(comments) {
  if (!Array.isArray(comments)) return { list: [], redactions: 0 };
  let redactions = 0;
  const list = comments.map((comment, index) => {
    const redacted = redactIdentifiers(normalizeText(comment?.text));
    redactions += redacted.count;
    return {
      comment_id: normalizeText(comment?.comment_id) || `comment-${index + 1}`,
      parent_comment_id: normalizeText(comment?.parent_comment_id) || null,
      depth: nonnegativeInteger(comment?.depth),
      text: redacted.text,
      reaction_count: nonnegativeIntegerOrNull(comment?.reaction_count),
      unavailable: Boolean(comment?.unavailable)
    };
  });
  return { list, redactions };
}
