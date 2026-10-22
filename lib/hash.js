export async function hashText(value) {
  if (!globalThis.crypto?.subtle) throw new Error("SHA-256 is unavailable in this environment.");
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
