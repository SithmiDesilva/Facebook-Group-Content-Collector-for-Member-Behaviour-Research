import test from "node:test";
import assert from "node:assert/strict";
import { fixture, loadPage } from "./dom-harness.mjs";
import { createRecord, createRun } from "../../lib/schema.js";

globalThis.chrome = { runtime: { getManifest: () => ({ version: "1.0.0" }) } };
const GROUP = "https://www.facebook.com/groups/sample/";
const feedHtml = await fixture("feed.html");

function feed() {
  const page = loadPage(feedHtml, GROUP);
  const detected = page.window.TilliTPageDetector.detectPosts();
  const byFixture = (name) => detected.find((post) => post.element.dataset.fixture === name);
  return { page, detected, byFixture, extract: (name) => plain(page.window.TilliTPageExtractor.extractPost(byFixture(name).element)) };
}

// Values from the jsdom realm have foreign prototypes; compare them as the JSON the extension would message.
const plain = (value) => JSON.parse(JSON.stringify(value));

test("detects feed posts, not comment articles or feed-unit wrappers, and focuses the post in view", () => {
  const { detected } = feed();
  assert.deepEqual([...detected.map((post) => post.element.dataset.fixture)], ["text-post", "media-post", "expanded-link-share"]);
  assert.equal(detected.filter((post) => post.focused).length, 1);
  assert.equal(detected[0].focused, true);
  assert.equal(detected[1].preview.parser_strategies[0], "detector:article");
});

test("extracts post body, source, visible time and outbound links without comment content", () => {
  const post = feed().extract("text-post");
  assert.equal(post.source_url, "https://www.facebook.com/groups/sample/posts/101/");
  assert.equal(post.post_id, "101");
  assert.equal(post.post_time_visible, "2h");
  assert.match(post.post_text, /sensitive skin/);
  assert.doesNotMatch(post.post_text, /tried it for a month/, "comment text is not part of the post body");
  assert.deepEqual(post.outbound_links, ["https://example.org/product-info"], "tracking stripped; comment links excluded");
  assert.ok(post.parser_strategies.includes("time:permalink-text"));
});

test("captures nested comments/replies in thread order with depth, parent, reactions and deleted markers", () => {
  const post = feed().extract("text-post");
  assert.equal(post.reported_comment_count, 3);
  assert.equal(post.captured_top_level_comments, 1);
  assert.equal(post.captured_replies, 2);
  const [comment, reply, deleted] = post.comments;
  assert.equal(comment.text, "I tried it for a month and it was fine.");
  assert.equal(comment.depth, 0);
  assert.equal(comment.reaction_count, 4);
  assert.equal(reply.depth, 1);
  assert.equal(reply.parent_comment_id, comment.comment_id);
  assert.equal(reply.text, "Did you use it daily?");
  assert.equal(deleted.unavailable, true);
  assert.equal(deleted.parent_comment_id, comment.comment_id);
});

test("flags remaining collapsed controls, unexpanded body, relevance sort and partial thread", () => {
  const post = feed().extract("text-post");
  assert.equal(post.body_see_more_detected, true);
  assert.equal(post.collapsed_controls_detected, 4, "body See more + comment See more + View all replies + View more comments");
  assert.equal(post.detected_comment_sort, "Most relevant");
  assert.equal(post.partial_thread, true);
  assert.ok(post.warnings.some((warning) => warning.includes("relevance-ranked")));
  assert.ok(post.critical_warnings.some((warning) => warning.includes("truncated")));
});

test("never reads author names or profile identifiers into the canonical record", () => {
  const extracted = feed().extract("text-post");
  const run = createRun({ groupCode: "G", groupUrl: GROUP, collectorId: "TM01", sortLabel: "New posts" });
  const record = createRecord(extracted, run, 1, "CAPTURED", null, null, { overrideNote: "Fixture" });
  const serialised = JSON.stringify(record);
  for (const forbidden of ["Fixture Member", "9001", "9002", "9003", "fixture.person@example.com", "555) 010-2030"]) {
    assert.equal(serialised.includes(forbidden), false, `${forbidden} must not be persisted`);
  }
  assert.match(record.post_text, /\[email removed\]/);
  assert.match(record.post_text, /\[phone removed\]/);
  assert.equal(record.redactions_applied, 2);
});

test("handles media-first posts, permalink.php story IDs, time elements and small avatars", () => {
  const { extract } = feed();
  const media = extract("media-post");
  assert.equal(media.media_only, true);
  assert.equal(media.post_text, "");
  assert.equal(media.reported_comment_count, null);
  assert.equal(media.post_time_visible, "Yesterday at 10:15");
  assert.deepEqual(media.outbound_links, ["https://example.org/article"]);

  const share = extract("expanded-link-share");
  assert.equal(share.post_id, "303");
  assert.equal(share.source_url, "https://www.facebook.com/permalink.php?story_fbid=303&id=777");
  assert.equal(share.post_time_visible, "September 3 at 9:00 AM");
  assert.equal(share.body_see_more_detected, false);
  assert.equal(share.collapsed_controls_detected, 0);
  assert.equal(share.media_only, false, "a 32px avatar in a profile link is not substantive media");
  assert.equal(share.reported_comment_count, 0);
  assert.equal(share.critical_warnings.length, 0);
});

test("prefers the post opened in a dialog over the feed behind it", async () => {
  const page = loadPage(await fixture("dialog.html"), "https://www.facebook.com/groups/sample/permalink/404/");
  const detected = page.window.TilliTPageDetector.detectPosts();
  assert.equal(detected.length, 1);
  assert.equal(detected[0].in_dialog, true);
  const post = plain(page.window.TilliTPageExtractor.extractPost(detected[0].element));
  assert.equal(post.post_id, "404");
  assert.equal(post.post_text, "Is this certification badge trustworthy?");
  assert.equal(post.post_time_visible, "2d");
  assert.equal(post.detected_comment_sort, "Newest");
  assert.deepEqual(post.comments.map(({ depth, text }) => [depth, text]), [
    [0, "Yes, it is audited yearly."],
    [1, "Source? Ask me via facebook.com/profile.php?id=424242"],
    [0, "Mine had the badge too."]
  ]);
  assert.equal(post.comments[1].reaction_count, 12);
  assert.equal(post.partial_thread, true);
  assert.ok(post.parser_strategies.includes("comment:dir-auto-fallback"));
  const run = createRun({ groupCode: "G", groupUrl: GROUP, collectorId: "TM01", sortLabel: "New posts" });
  const record = createRecord(post, run, 1, "CAPTURED");
  assert.equal(JSON.stringify(record).includes("424242"), false);
});

test("falls back to the page permalink and warns instead of guessing when no source exists", () => {
  const html = `<div role="article" data-top="0" data-height="300"><div data-ad-comet-preview="message">Permalink page body</div></div>`;
  const permalinkPage = loadPage(html, "https://www.facebook.com/groups/sample/posts/505/?ref=notif");
  const [onPermalink] = permalinkPage.window.TilliTPageDetector.detectPosts();
  const post = permalinkPage.window.TilliTPageExtractor.extractPost(onPermalink.element);
  assert.equal(post.source_url, "https://www.facebook.com/groups/sample/posts/505/");
  assert.ok(post.parser_strategies.includes("source:page-permalink"));

  const feedPage = loadPage(html, GROUP);
  const [inFeed] = feedPage.window.TilliTPageDetector.detectPosts();
  const unsourced = feedPage.window.TilliTPageExtractor.extractPost(inFeed.element);
  assert.equal(unsourced.source_url, null);
  assert.equal(unsourced.post_id, null);
  assert.equal(unsourced.post_time_visible, null);
  assert.ok(unsourced.critical_warnings.some((warning) => warning.includes("documented exception")));
});
