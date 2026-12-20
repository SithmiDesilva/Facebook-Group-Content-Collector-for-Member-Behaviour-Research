import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalPostKey, containsDirectIdentifier, contentHash, normalizePostText, normalizeText, redactIdentifiers, textHash
} from "../../lib/normalize.js";

test("redacts emails, phone numbers and profile links but keeps ordinary numbers", () => {
  const { text, count } = redactIdentifiers(
    "Mail a.b@example.co.uk, call 0412 345 678 or +44 20 7946 0958, see https://www.facebook.com/profile.php?id=1234567. " +
    "Price $12.99, batch 2023-2024, 150 posts, code 12345."
  );
  assert.equal(count, 4);
  assert.doesNotMatch(text, /example\.co\.uk|0412|7946|1234567/);
  assert.match(text, /\$12\.99, batch 2023-2024, 150 posts, code 12345\./);
  assert.equal(containsDirectIdentifier(text), false);
  assert.equal(containsDirectIdentifier("contact me: x@y.org"), true);
});

test("keeps story IDs in duplicate keys and hashes text independently of the post", () => {
  assert.notEqual(canonicalPostKey("https://www.facebook.com/permalink.php?story_fbid=1&id=2"),
    canonicalPostKey("https://www.facebook.com/permalink.php?story_fbid=3&id=2"));
  assert.equal(canonicalPostKey("https://www.facebook.com/groups/g/posts/4/?ref=x#c"), "https://www.facebook.com/groups/g/posts/4");
  assert.equal(textHash("Same  Post"), textHash("same post"));
  assert.equal(textHash(""), null);
});

test("normalizes whitespace without retaining extra spacing", () => {
  assert.equal(normalizeText("  a\n  b\tc "), "a b c");
});

test("normalizes text and produces stable duplicate hashes", () => {
  assert.equal(normalizePostText("  Product\n review "), "product review");
  assert.equal(contentHash("Same\npost", "https://www.facebook.com/groups/g/posts/4?ref=x"),
    contentHash("same post", "https://www.facebook.com/groups/g/posts/4"));
});
