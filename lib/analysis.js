// Builds analysis_dataset.json: one self-contained JSON document per group run, intended to be handed to an
// analyst or AI model. It carries the completeness verdict, the sampling ledger and the current captured posts
// with comment threads nested as trees. It is derived from the canonical dataset; it never adds information.
export const ANALYSIS_FORMAT = "tillit-analysis-dataset";
export const ANALYSIS_FORMAT_VERSION = "1.0.0";

const CAPTURE_STATUSES = ["CAPTURED", "RECAPTURED"];

export function buildAnalysisDataset(run, records, qa, { final = false } = {}) {
  const current = records.filter((record) => record.is_current !== false)
    .sort((a, b) => a.encounter_sequence - b.encounter_sequence);
  const captured = current.filter((record) => CAPTURE_STATUSES.includes(record.status))
    .sort((a, b) => a.sample_sequence - b.sample_sequence);
  const summary = qa.summary || {};
  const target = run.target_count;
  const sampleComplete = captured.length === target && captured.every((record, index) => record.sample_sequence === index + 1);
  const unresolvedCritical = current.reduce((sum, record) => sum + (record.critical_warnings?.length || 0), 0);
  const notReadyReasons = [
    ...(final ? [] : ["Package is a CHECKPOINT, not a finalised run."]),
    ...(qa.status === "PASS" ? [] : [`Automatic QA status is ${qa.status}.`]),
    ...(sampleComplete ? [] : [`Captured posts are not exactly sample 1..${target} (have ${captured.length}).`]),
    ...(unresolvedCritical ? [`${unresolvedCritical} unresolved critical warning(s).`] : [])
  ];

  return {
    format: ANALYSIS_FORMAT,
    format_version: ANALYSIS_FORMAT_VERSION,
    run: {
      run_id: run.run_id,
      group_code: run.group_code,
      group_url: run.group_url,
      collector_id: run.collector_id,
      post_order_label: run.post_order_label,
      started_at: run.started_at,
      completed_at: run.completed_at || null,
      export_type: final ? "FINAL" : "CHECKPOINT",
      schema_version: run.schema_version,
      extension_versions_used: run.extension_versions_used || [run.extension_version],
      anonymisation_mode: captured[0]?.anonymisation_mode || "no-author-export"
    },
    completeness: {
      ready_for_analysis: notReadyReasons.length === 0,
      not_ready_reasons: notReadyReasons,
      qa_status: qa.status,
      target_count: target,
      captured_count: captured.length,
      sample_sequence_complete: sampleComplete,
      encountered_count: run.encounter_count,
      skipped_count: current.filter((record) => record.status === "SKIPPED").length,
      needs_review_count: current.filter((record) => record.status === "NEEDS_REVIEW").length,
      duplicates_blocked: run.duplicate_count || 0,
      unresolved_critical_warnings: unresolvedCritical,
      partial_thread_count: summary.partial_thread_count ?? 0,
      relevance_ranked_thread_count: summary.relevance_ranked_count ?? 0,
      posts_with_collapsed_controls: summary.remaining_collapsed_controls_count ?? 0,
      posts_missing_url: captured.filter((record) => !record.source_url).length,
      posts_missing_visible_time: captured.filter((record) => !record.post_time_visible).length,
      warning_override_count: summary.warning_override_count ?? 0,
      correction_count: summary.correction_count ?? 0,
      skip_reason_distribution: summary.skip_reason_distribution || {},
      skip_rate: summary.skip_rate ?? 0,
      total_comments_captured: captured.reduce((sum, record) => sum + record.comments.length, 0),
      qa_errors: qa.errors,
      qa_warnings: qa.warnings
    },
    sampling: {
      rule: `Posts processed one by one in the group's "${run.post_order_label}" order until ${target} substantive posts were captured. Skipped posts do not count toward the target but remain in the ledger.`,
      ledger: current.map((record) => ({
        encounter_sequence: record.encounter_sequence,
        status: record.status,
        sample_sequence: record.sample_sequence,
        skip_reason: record.skip_reason?.code || null,
        skip_note: record.skip_reason?.note || null,
        source_url: record.source_url,
        post_time_visible: record.post_time_visible
      }))
    },
    data_notes: [
      "Author names, profile links and user IDs are never collected; emails, phone numbers and profile links typed in text are replaced with placeholders.",
      "post_time_visible is the relative or absolute time text Facebook displayed at capture, not an exact timestamp.",
      "thread.partial_thread=true means not every comment was loaded; do not treat that thread as complete.",
      "thread.comment_sort 'Most relevant' or 'Top comments' means comments may be relevance-ranked rather than complete or chronological.",
      "comment.unavailable=true marks a deleted or unavailable comment whose text could not be read.",
      "quality.warning_overrides are known issues the collector accepted with a written note."
    ],
    posts: captured.map(toAnalysisPost)
  };
}

function toAnalysisPost(record) {
  return {
    sample_sequence: record.sample_sequence,
    encounter_sequence: record.encounter_sequence,
    record_id: record.record_id,
    post_id: record.post_id,
    source_url: record.source_url,
    post_time_visible: record.post_time_visible,
    post_text: record.post_text,
    media_only: record.media_only,
    outbound_links: record.outbound_links,
    thread: {
      reported_comment_count: record.reported_comment_count,
      captured_top_level_comments: record.captured_top_level_comments,
      captured_replies: record.captured_replies,
      partial_thread: record.partial_thread,
      comment_sort: record.detected_comment_sort,
      collapsed_controls_remaining: record.collapsed_controls_detected
    },
    quality: {
      warnings: record.warnings,
      warning_overrides: record.warning_overrides || [],
      body_see_more_detected: record.body_see_more_detected,
      recaptured: record.status === "RECAPTURED",
      correction_note: record.correction_note || null
    },
    comments: commentTree(record.comments)
  };
}

// Nests replies under their parent; a reply whose parent was not loaded stays at top level, flagged.
function commentTree(comments) {
  const nodes = new Map(comments.map((comment) => [comment.comment_id, {
    comment_id: comment.comment_id,
    depth: comment.depth,
    text: comment.text,
    reaction_count: comment.reaction_count,
    unavailable: comment.unavailable,
    replies: []
  }]));
  const roots = [];
  for (const comment of comments) {
    const node = nodes.get(comment.comment_id);
    const parent = comment.parent_comment_id ? nodes.get(comment.parent_comment_id) : null;
    if (parent) parent.replies.push(node);
    else {
      if (comment.parent_comment_id || comment.depth > 0) node.parent_not_loaded = true;
      roots.push(node);
    }
  }
  return roots;
}
