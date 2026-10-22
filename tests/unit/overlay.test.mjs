import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { fixture, loadPage } from "./dom-harness.mjs";

const GROUP = "https://www.facebook.com/groups/sample/";

test("MutationObserver refreshes detections after SPA DOM changes without interacting with Facebook", async () => {
  const page = loadPage(await fixture("feed.html"), GROUP, { overlay: true });
  const initial = page.messages.at(-1);
  assert.equal(initial.type, "TILLIT_PAGE_CHANGED");
  assert.equal(initial.payload.supported, true);
  assert.equal(initial.payload.posts.length, 3);
  assert.equal(JSON.stringify(initial.payload).includes("Fixture Member"), false, "previews carry no author names");

  const unit = page.document.createElement("div");
  unit.setAttribute("aria-posinset", "4");
  unit.dataset.top = "100";
  unit.dataset.height = "200";
  unit.innerHTML = `<div role="article"><a href="https://www.facebook.com/groups/sample/posts/606/">1m</a>
    <div data-ad-comet-preview="message">Newly loaded post</div></div>`;
  page.document.querySelector('[role="feed"]').append(unit);
  await wait(450);
  assert.equal(page.messages.at(-1).payload.posts.length, 4);

  // SPA navigation away from the group disables the overlay.
  page.window.history.pushState({}, "", "/marketplace/");
  page.document.body.append(page.document.createElement("span"));
  await wait(200);
  assert.equal(page.messages.at(-1).payload.supported, false);
  assert.equal(page.messages.at(-1).payload.posts.length, 0);
  assert.deepEqual(page.interactions, [], "no clicks or scrolling are ever triggered");
});

test("answers extraction and badge requests from the side panel", async () => {
  const page = loadPage(await fixture("feed.html"), GROUP, { overlay: true });
  const state = await page.send({ type: "TILLIT_GET_PAGE_STATE" });
  const target = state.posts.find((post) => post.post_id === "101");
  const extracted = await page.send({ type: "TILLIT_EXTRACT_POST", candidate_id: target.candidate_id });
  assert.equal(extracted.ok, true);
  assert.equal(extracted.post.captured_replies, 2);
  assert.ok(extracted.post.parser_strategies.includes("detector:article"));
  const missing = await page.send({ type: "TILLIT_EXTRACT_POST", candidate_id: "gone" });
  assert.equal(missing.ok, false);
  const badges = await page.send({ type: "TILLIT_SET_BADGES", statuses: [[target.source_url, "CAPTURED #001"]] });
  assert.equal(badges.ok, true);
  assert.equal(page.document.querySelectorAll('[role="article"] .badge').length, 0, "badges live only in the overlay shadow root");
  assert.deepEqual(page.interactions, []);
});
