export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function normalizePostText(value) {
  return normalizeText(value).toLowerCase();
}

export function contentHash(text, sourceUrl = "", postId = "") {
  const stablePart = normalizeText(postId) || canonicalPostKey(sourceUrl);
  return fnv64(`${stablePart}\n${normalizePostText(text)}`);
}

// Text-only hash, used to flag the same discussion appearing in several groups (different post IDs).
export function textHash(text) {
  const normalized = normalizePostText(text);
  return normalized ? fnv64(normalized) : null;
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PROFILE_URL = /\b(?:https?:\/\/)?(?:[a-z]+\.)?facebook\.com\/(?:profile\.php\?id=\d+|people\/[^\s/]+\/\d+|groups\/[^\s/]+\/user\/\d+)[^\s]*/gi;
const PHONE = /(?<![\w/])\+?\(?\d[\d\s().-]{7,}\d(?![\w/])/g;

// Non-global copies for stateless testing (QA privacy scan).
const EMAIL_TEST = new RegExp(EMAIL.source, "i");
const PROFILE_URL_TEST = new RegExp(PROFILE_URL.source, "i");

export function containsDirectIdentifier(value) {
  return typeof value === "string" && (EMAIL_TEST.test(value) || PROFILE_URL_TEST.test(value));
}

// Removes direct identifiers that members sometimes type into discussion text.
export function redactIdentifiers(value) {
  let count = 0;
  const text = String(value ?? "")
    .replace(PROFILE_URL, () => { count += 1; return "[profile link removed]"; })
    .replace(EMAIL, () => { count += 1; return "[email removed]"; })
    .replace(PHONE, (match) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 9 || digits.length > 15 || /^(?:19|20)\d{2}\D+(?:19|20)\d{2}$/.test(match.trim())) return match;
      count += 1;
      return "[phone removed]";
    });
  return { text, count };
}

function fnv64(value) {
  let hash = 0xcbf29ce484222325n;
  for (const character of value) {
    hash ^= BigInt(character.codePointAt(0));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

// Duplicate-detection key for a post URL. Keeps story_fbid/id, which identify the post on permalink.php URLs.
export function canonicalPostKey(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    const kept = ["story_fbid", "id"].filter((key) => url.searchParams.get(key))
      .map((key) => `${key}=${url.searchParams.get(key)}`);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}${kept.length ? `?${kept.join("&")}` : ""}`;
  } catch {
    return "";
  }
}

