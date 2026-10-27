import { MAX_TARGET_COUNT, MIN_TARGET_COUNT, RECORD_STATUSES, SCHEMA_VERSION, SKIP_REASONS } from "./schema.js";
import { canonicalPostKey, containsDirectIdentifier } from "./normalize.js";

const CAPTURE_STATUSES = new Set(["CAPTURED", "RECAPTURED"]);
const IDENTITY_KEY = /(^|_)(author|participant|profile|email|phone|user_name|username|user_id|facebook_id|avatar|profile_image)(_|$)/i;

export function validateRecord(record) {
  return validateRecords([record]).errors;
}

export function validateRecords(records) {
  if (!Array.isArray(records)) return { errors: ["Dataset must be an array of records."], warnings: [] };
  const errors = [];
  for (const [index, record] of records.entries()) {
    errors.push(...validateOne(record).map((message) => `Record ${index + 1}: ${message}`));
  }
  return { errors, warnings: [] };
}

export function runQA(run, records, { final = false } = {}) {
  const errors = [];
  const warnings = [];
  if (!run || typeof run !== "object") {
    errors.push("Run manifest is missing.");
    return report(errors, warnings, {}, []);
  }
  if (run.schema_version !== SCHEMA_VERSION) errors.push(`Unsupported schema version: ${run.schema_version || "missing"}.`);
  if (!run.run_id || !run.group_code || !run.collector_id) errors.push("Run identity is incomplete.");
  if (!Number.isInteger(run.target_count) || run.target_count < MIN_TARGET_COUNT || run.target_count > MAX_TARGET_COUNT) {
    errors.push(`Run target_count must be a whole number from ${MIN_TARGET_COUNT} to ${MAX_TARGET_COUNT}.`);
  }
  if (Array.isArray(run.target_history) && run.target_history.length) {
    const changes = run.target_history.map((change) => `${change.from} -> ${change.to}${change.note ? ` (${change.note})` : ""}`);
    warnings.push(`Target was changed during the run: ${changes.join("; ")}.`);
  }
  if (!run.extension_version) errors.push("Run extension_version is missing.");
  if (!Number.isFinite(Date.parse(run.started_at))) errors.push("Run started_at must be a valid ISO date.");
  if (run.completed_at && !Number.isFinite(Date.parse(run.completed_at))) errors.push("Run completed_at must be a valid ISO date or null.");
  if (!run.post_order_label) errors.push("Run post_order_label is missing.");
  if (run.group_url && !isFacebookUrl(run.group_url)) errors.push("Run group_url must be an HTTPS Facebook URL.");
  if (!Array.isArray(records)) {
    errors.push("Dataset must be an array of records.");
    return report(errors, warnings, {}, []);
  }

  const versionsUsed = Array.isArray(run.extension_versions_used) && run.extension_versions_used.length
    ? run.extension_versions_used : [run.extension_version];
  if (!versionsUsed.includes(run.extension_version)) errors.push("Run extension_versions_used must include extension_version.");
  if (versionsUsed.length > 1) warnings.push(`Extension was updated mid-run: ${versionsUsed.join(" -> ")}. Confirm parser compatibility.`);
  const bySequence = records.filter((record) => !record?.revision_of)
    .sort((a, b) => a.encounter_sequence - b.encounter_sequence);
  const activeCaptured = records.filter((record) => record?.is_current !== false && CAPTURE_STATUSES.has(record?.status));
  const active = records.filter((record) => record?.is_current !== false);
  for (const [index, record] of records.entries()) {
    for (const message of validateOne(record)) errors.push(`Record ${index + 1}: ${message}`);
    if (record?.run_id !== run.run_id) errors.push(`Record ${index + 1}: run_id does not match the manifest.`);
    if (record?.group_code && record.group_code !== run.group_code) errors.push(`Record ${index + 1}: group_code does not match the manifest.`);
    if (record?.extension_version && !versionsUsed.includes(record.extension_version)) {
      errors.push(`Record ${index + 1}: extension_version ${record.extension_version} is not recorded in the run manifest.`);
    }
  }

  const seenPostIds = new Set();
  const seenUrls = new Set();
  const seenFallbackHashes = new Set();
  for (const record of activeCaptured) {
    const source = canonicalUrl(record.source_url);
    if (record.post_id && seenPostIds.has(record.post_id)) errors.push(`Duplicate captured post ID: ${record.post_id}.`);
    if (record.post_id) seenPostIds.add(record.post_id);
    if (source && seenUrls.has(source)) errors.push(`Duplicate captured source URL: ${source}.`);
    if (source) seenUrls.add(source);
    if (!record.post_id && !record.source_url && record.content_hash && seenFallbackHashes.has(record.content_hash)) {
      errors.push(`Duplicate captured fallback content hash: ${record.content_hash}.`);
    }
    if (!record.post_id && !record.source_url && record.content_hash) seenFallbackHashes.add(record.content_hash);
  }

  bySequence.forEach((record, index) => {
    if (record.encounter_sequence !== index + 1) errors.push("Encounter sequence must be contiguous from 1.");
  });
  if (run.encounter_count !== undefined && run.encounter_count !== bySequence.length) {
    errors.push("Run manifest encounter_count does not match the encounter ledger.");
  }
  const currentCapturedCount = activeCaptured.length;
  const currentSkippedCount = active.filter((record) => record.status === "SKIPPED").length;
  const currentReviewCount = active.filter((record) => record.status === "NEEDS_REVIEW").length;
  if (run.captured_count !== undefined && run.captured_count !== currentCapturedCount) {
    errors.push("Run manifest captured_count does not match current captured records.");
  }
  if (run.skipped_count !== undefined && run.skipped_count !== currentSkippedCount) {
    errors.push("Run manifest skipped_count does not match the current ledger.");
  }
  if (run.review_count !== undefined && run.review_count !== currentReviewCount) {
    errors.push("Run manifest review_count does not match the current ledger.");
  }
  const currentPartialCount = activeCaptured.filter((record) => record.partial_thread).length;
  if (run.partial_thread_count !== undefined && run.partial_thread_count !== currentPartialCount) {
    errors.push("Run manifest partial_thread_count does not match current captured records.");
  }
  if (Array.isArray(run.warnings_summary)) {
    const criticalWarnings = active.flatMap((record) => record.critical_warnings || []);
    if (JSON.stringify([...run.warnings_summary].sort()) !== JSON.stringify(criticalWarnings.sort())) {
      errors.push("Run manifest warnings_summary does not match unresolved critical warnings.");
    }
  }
  for (const record of active) {
    if (!RECORD_STATUSES.includes(record.status)) errors.push(`Encounter ${record.encounter_sequence} has a missing or invalid status.`);
    if (record.status === "SKIPPED" && (!record.skip_reason || !SKIP_REASONS.includes(record.skip_reason.code))) {
      errors.push(`Encounter ${record.encounter_sequence}: SKIPPED requires a standard skip_reason.`);
    }
    if (record.status === "SKIPPED" && record.skip_reason?.code === "OTHER" && !record.skip_reason.note) {
      errors.push(`Encounter ${record.encounter_sequence}: OTHER skip reason requires a note.`);
    }
    const documentedSourceException = /Collector note:/.test(record.source_warning || "") ||
      (record.warning_overrides || []).some((override) => /url|source/i.test(override.warning));
    if (CAPTURE_STATUSES.has(record.status) && !record.source_url && !record.post_id && !documentedSourceException) {
      errors.push(`Encounter ${record.encounter_sequence}: captured record lacks a source reference or documented exception.`);
    }
    if (CAPTURE_STATUSES.has(record.status) && !record.post_text && !record.media_only) {
      errors.push(`Encounter ${record.encounter_sequence}: captured text is empty without media_only=true.`);
    }
    if (record.critical_warnings?.length) {
      errors.push(`Encounter ${record.encounter_sequence}: unresolved critical parser warnings.`);
    }
    if (CAPTURE_STATUSES.has(record.status) && !Number.isInteger(record.sample_sequence)) {
      errors.push(`Encounter ${record.encounter_sequence}: captured item requires a sample_sequence.`);
    }
    if (!CAPTURE_STATUSES.has(record.status) && record.sample_sequence !== null) {
      errors.push(`Encounter ${record.encounter_sequence}: non-captured item must not have a sample_sequence.`);
    }
    if (record.status === "RECAPTURED" && !record.revision_of) {
      errors.push(`Encounter ${record.encounter_sequence}: RECAPTURED item requires revision_of.`);
    }
    if (Array.isArray(record.comments)) {
      const topLevel = record.comments.filter((comment) => comment.depth === 0).length;
      const replies = record.comments.filter((comment) => comment.depth > 0).length;
      if (topLevel !== record.captured_top_level_comments || replies !== record.captured_replies) {
        errors.push(`Encounter ${record.encounter_sequence}: comment totals do not match the captured comment records.`);
      }
    }
    if (containsIdentityField(record)) errors.push(`Encounter ${record.encounter_sequence}: raw identity/profile field found in standard export.`);
    if (containsIdentifierText(record)) errors.push(`Encounter ${record.encounter_sequence}: email address or Facebook profile URL found in exported text.`);
    if (record.partial_thread && record.collapsed_controls_detected === 0 && record.reported_comment_count === null &&
        !record.warnings.some((warning) => /partial|platform/i.test(warning))) {
      warnings.push(`Encounter ${record.encounter_sequence}: partial thread has no recorded reason.`);
    }
    if (!record.post_time_visible) warnings.push(`Encounter ${record.encounter_sequence}: visible post time is missing.`);
    if (!record.source_url) warnings.push(`Encounter ${record.encounter_sequence}: source URL is missing.`);
  }

  const sampleSequences = activeCaptured.map((record) => record.sample_sequence).sort((a, b) => a - b);
  if (sampleSequences.some((sequence) => !Number.isInteger(sequence))) errors.push("Captured sample_sequence values must be integers.");
  if (new Set(sampleSequences).size !== sampleSequences.length) errors.push("Captured sample_sequence contains duplicates.");
  sampleSequences.forEach((sequence, index) => {
    if (sequence !== index + 1) errors.push("Sample sequence must be contiguous from 1.");
  });
  [...activeCaptured].sort((a, b) => a.encounter_sequence - b.encounter_sequence).forEach((record, index) => {
    if (record.sample_sequence !== index + 1) errors.push("Sample sequence must follow encounter order.");
  });
  if (final) {
    const target = run.target_count;
    if (activeCaptured.length !== target) {
      errors.push(`Final run requires exactly ${target} captured posts (the run target); ${activeCaptured.length} are captured.`);
    }
    if (sampleSequences.length !== target || sampleSequences.some((sequence, index) => sequence !== index + 1)) {
      errors.push(`Final sample_sequence must be exactly 1..${target}.`);
    }
    if (currentReviewCount > 0) errors.push("Final run cannot contain unresolved NEEDS_REVIEW records.");
  }

  const commentCounts = activeCaptured.map((record) => record.captured_top_level_comments + record.captured_replies);
  const reportData = {
    run_id: run.run_id,
    schema_version: run.schema_version,
    extension_version: run.extension_version,
    final,
    status: errors.length ? "FAIL" : "PASS",
    captured_count: activeCaptured.length,
    encountered_count: active.length,
    skipped_count: active.filter((record) => record.status === "SKIPPED").length,
    review_count: active.filter((record) => record.status === "NEEDS_REVIEW").length,
    duplicate_count: run.duplicate_count || 0,
    missing_url_count: active.filter((record) => !record.source_url).length,
    missing_time_count: active.filter((record) => !record.post_time_visible).length,
    comment_count_distribution: distribution(commentCounts),
    partial_thread_count: activeCaptured.filter((record) => record.partial_thread).length,
    remaining_collapsed_controls_count: activeCaptured.filter((record) => record.collapsed_controls_detected > 0).length,
    relevance_ranked_count: activeCaptured.filter((record) => /most relevant|relevance/i.test(record.detected_comment_sort || "")).length,
    recapture_revision_count: records.filter((record) => record.status === "RECAPTURED").length,
    revision_count: records.filter((record) => record.revision_of).length,
    correction_count: records.filter((record) => record.correction_note).length,
    warning_override_count: activeCaptured.reduce((sum, record) => sum + (record.warning_overrides?.length || 0), 0),
    skip_reason_distribution: distribution(active.filter((record) => record.status === "SKIPPED")
      .map((record) => record.skip_reason?.code || "MISSING")),
    skip_rate: active.length ? Number((active.filter((record) => record.status === "SKIPPED").length / active.length).toFixed(3)) : 0,
    captured_with_comments: activeCaptured.filter((record) => record.comments.length > 0).length,
    captured_without_reported_count: activeCaptured.filter((record) => record.reported_comment_count === null).length,
    reported_vs_captured_mismatch_count: activeCaptured.filter((record) =>
      record.reported_comment_count !== null && record.reported_comment_count > record.comments.length).length,
    media_only_count: activeCaptured.filter((record) => record.media_only).length,
    redactions_applied: active.reduce((sum, record) => sum + (record.redactions_applied || 0), 0),
    extension_versions_used: versionsUsed,
    parser_strategies: [...new Set(active.flatMap((record) => record.parser_strategies || []))],
    errors,
    warnings
  };
  return report(errors, warnings, reportData, records);
}

function report(errors, warnings, details, records) {
  return {
    schema_version: SCHEMA_VERSION,
    status: errors.length ? "FAIL" : "PASS",
    errors,
    warnings,
    summary: details,
    record_count: Array.isArray(records) ? records.length : 0
  };
}

function validateOne(record) {
  const errors = [];
  if (!record || typeof record !== "object" || Array.isArray(record)) return ["Record must be an object."];
  if (typeof record.record_id !== "string" || !record.record_id) errors.push("record_id is required.");
  if (typeof record.run_id !== "string" || !record.run_id) errors.push("run_id is required.");
  if (!Number.isInteger(record.encounter_sequence) || record.encounter_sequence < 1) errors.push("encounter_sequence must be positive.");
  if (!RECORD_STATUSES.includes(record.status)) errors.push("status is missing or invalid.");
  if (!Number.isFinite(Date.parse(record.captured_at))) errors.push("captured_at must be a valid ISO date.");
  if (record.sample_sequence !== null && record.sample_sequence !== undefined &&
      (!Number.isInteger(record.sample_sequence) || record.sample_sequence < 1)) errors.push("sample_sequence must be a positive integer or null.");
  if (record.is_current !== undefined && typeof record.is_current !== "boolean") errors.push("is_current must be a boolean.");
  if (record.revision_of !== null && record.revision_of !== undefined && typeof record.revision_of !== "string") {
    errors.push("revision_of must be a record ID or null.");
  }
  if (typeof record.post_text !== "string") errors.push("post_text must be a string.");
  if (record.reported_comment_count !== null && record.reported_comment_count !== undefined &&
      (!Number.isInteger(record.reported_comment_count) || record.reported_comment_count < 0)) {
    errors.push("reported_comment_count must be a non-negative integer or null.");
  }
  if (!Array.isArray(record.comments) || !Array.isArray(record.outbound_links) || !Array.isArray(record.warnings)) {
    errors.push("comments, outbound_links and warnings must be arrays.");
  }
  if (containsIdentityField(record)) errors.push("raw identity/profile field found.");
  if (record.source_url && !isFacebookUrl(record.source_url)) errors.push("source_url must be a Facebook URL.");
  if (typeof record.content_hash !== "string" || !record.content_hash) errors.push("content_hash is required.");
  if (record.run_id && !Number.isInteger(record.captured_top_level_comments)) errors.push("captured_top_level_comments must be an integer.");
  if (record.run_id && !Number.isInteger(record.captured_replies)) errors.push("captured_replies must be an integer.");
  if (record.run_id && (!Number.isInteger(record.collapsed_controls_detected) || record.collapsed_controls_detected < 0)) {
    errors.push("collapsed_controls_detected must be a non-negative integer.");
  }
  if (record.warning_overrides !== undefined) {
    if (!Array.isArray(record.warning_overrides) ||
        record.warning_overrides.some((override) => !override?.warning || !String(override.note || "").trim())) {
      errors.push("warning_overrides must each contain the warning and a collector note.");
    }
  }
  if (Array.isArray(record.comments)) {
    const commentIds = new Set();
    for (const [index, comment] of record.comments.entries()) {
      if (!comment || typeof comment !== "object" || !comment.comment_id || typeof comment.text !== "string" ||
          !Number.isInteger(comment.depth) || comment.depth < 0) {
        errors.push(`comments[${index}] has an invalid shape.`);
      } else if (commentIds.has(comment.comment_id)) {
        errors.push(`comments contains duplicate comment_id ${comment.comment_id}.`);
      } else {
        commentIds.add(comment.comment_id);
      }
    }
  }
  return errors;
}

function isFacebookUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(^|\.)facebook\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function containsIdentityField(value) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => IDENTITY_KEY.test(key) ||
    (Array.isArray(item) ? item.some(containsIdentityField) : containsIdentityField(item)));
}

// Regex privacy scan over every exported string value (structural checks alone miss identifiers typed into text).
function containsIdentifierText(value) {
  if (typeof value === "string") return containsDirectIdentifier(value);
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some(containsIdentifierText);
}

function canonicalUrl(value) {
  return canonicalPostKey(value) || String(value || "");
}

function distribution(values) {
  return values.reduce((result, count) => {
    result[count] = (result[count] || 0) + 1;
    return result;
  }, {});
}
