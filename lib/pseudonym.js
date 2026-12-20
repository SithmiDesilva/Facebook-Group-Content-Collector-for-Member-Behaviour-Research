// OPTIONAL pseudonymous participant tracking: interface stub only (guide section 2.6).
// Disabled by default and not wired into extraction. A future, privacy-reviewed build may enable it to compute a
// salted one-way hash locally from a stable profile reference and export only that hash. Raw names, profile URLs
// and numeric user IDs must never be exported or persisted, in any mode.

export const STANDARD_ANONYMISATION_MODE = "no-author-export";
export const PSEUDONYMOUS_ANONYMISATION_MODE = "salted-participant-hash";
export const PSEUDONYMOUS_MODE_ENABLED = false;

export function anonymisationMode() {
  return PSEUDONYMOUS_MODE_ENABLED ? PSEUDONYMOUS_ANONYMISATION_MODE : STANDARD_ANONYMISATION_MODE;
}

/**
 * Returns a participant pseudonym, or null while the mode is disabled.
 * @param {string} stableReference transient profile reference; discarded by the caller immediately after hashing
 * @param {string} projectSalt per-research-project salt so pseudonyms cannot be linked across projects
 */
export async function participantPseudonym(stableReference, projectSalt) {
  if (!PSEUDONYMOUS_MODE_ENABLED) return null;
  if (!stableReference || !projectSalt || projectSalt.length < 16) {
    throw new TypeError("A stable reference and a project salt of at least 16 characters are required.");
  }
  const bytes = new TextEncoder().encode(`${projectSalt}\u0000${stableReference}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `p_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24)}`;
}
