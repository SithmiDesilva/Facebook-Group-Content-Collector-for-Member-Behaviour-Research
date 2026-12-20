// End-to-end: the real side panel module talks to the real content scripts on a sanitised fixture page.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { fixture, loadPage } from "./dom-harness.mjs";
import { installMemoryIndexedDB, memoryStorageArea } from "./idb-memory.mjs";

const panelHtml = await readFile(new URL("../../sidepanel/sidepanel.html", import.meta.url), "utf8");
const panel = new JSDOM(panelHtml, { url: "chrome-extension://test/sidepanel/sidepanel.html" });
const facebook = loadPage(await fixture("feed.html"), "https://www.facebook.com/groups/sample/", { overlay: true });

const downloads = [];
const panelListeners = [];
installMemoryIndexedDB();
Object.assign(globalThis, {
  document: panel.window.document,
  Option: panel.window.Option,
  chrome: {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: "1.0.0" }),
      onMessage: { addListener: (listener) => panelListeners.push(listener) }
    },
    storage: { local: memoryStorageArea() },
    tabs: {
      query: async () => [{ id: 7 }],
      // Messages are serialised between extension contexts; JSON mimics that across the two jsdom realms.
      sendMessage: (tabId, message, callback) => {
        facebook.send(JSON.parse(JSON.stringify(message))).then((response) => callback(JSON.parse(JSON.stringify(response))));
      },
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} }
    },
    downloads: { download: async (options) => { downloads.push(options); return downloads.length; } },
    permissions: { contains: async () => true }
  }
});
panel.window.HTMLElement.prototype.scrollIntoView = () => {};
// Long cosmetic timers (blob URL revocation) must not keep the test process alive.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => {
  const timer = realSetTimeout(callback, delay, ...args);
  if (delay >= 1000) timer.unref();
  return timer;
};
after(() => {
  panel.window.close();
  facebook.window.close();
});

await import("../../sidepanel/sidepanel.js");
const $ = (selector) => panel.window.document.querySelector(selector);
const status = () => $("#status").textContent;
const settle = () => wait(60);
const click = async (selector) => { $(selector).click(); await settle(); };

test("starts a run on the open group and shows the focused post's completeness", async () => {
  await settle();
  assert.equal($("#group-code").value, "sample", "group code is prefilled from the page URL");
  $("#group-code").value = "GF_US_01";
  $("#collector-id").value = "TM03";
  $("#sort-label").value = "New posts";
  $("#new-run-form").dispatchEvent(new panel.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(status(), /^Started 20\d\d-\d\d-\d\d_GF_US_01_TM03_/);
  assert.equal($("#captured-count").textContent, "0 / 150");
  const completeness = $("#completeness").textContent;
  assert.match(completeness, /Post “See more” control: still present/);
  assert.match(completeness, /Comment sort: Most relevant/);
  assert.match(completeness, /CRITICAL: Post body text may be truncated/);
  assert.equal($("#override-label").hidden, false);
  assert.equal($("#parser-health").textContent, "Parser: Warning");
});

test("blocks capture on a critical warning until an override note is given", async () => {
  await click("#capture");
  assert.match(status(), /Critical warning/);
  assert.equal($("#encountered-count").textContent, "0");
  $("#override-note").value = "Pilot: body fully visible despite control";
  await click("#capture");
  assert.match(status(), /CAPTURED saved as encounter 1, sample #1/);
  assert.equal($("#captured-count").textContent, "1 / 150");
  assert.equal($("#progress-percent").textContent, "0.7%");
  await click("#capture");
  assert.match(status(), /Duplicate blocked/);
  assert.equal($("#duplicate-count").textContent, "1");
  assert.equal($("#encountered-count").textContent, "1");
});

test("requires a skip reason, records skips, and exports a checkpoint package", async () => {
  const media = [...$("#post-select").options].find((option) => option.textContent.includes("/posts/202/"));
  $("#post-select").value = media.value;
  $("#post-select").dispatchEvent(new panel.window.Event("change"));
  await click("#skip");
  assert.match(status(), /Choose a skip reason/);
  $("#skip-reason").value = "OFF_TOPIC";
  await click("#skip");
  assert.match(status(), /SKIPPED saved as encounter 2/);
  assert.equal($("#skipped-count").textContent, "1");
  assert.match($("#ledger").textContent, /#2 SKIPPED.*OFF_TOPIC/);

  await click("#checkpoint");
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^TILLIT_FB_GF_US_01_TM03_\d{8}_v1\.0\.0_CHECKPOINT_001\.zip$/);
  await click("#run-qa");
  assert.match($("#qa-heading").textContent, /^Run QA: PASS/);
  await click("#finalise");
  assert.match($("#qa-heading").textContent, /^Finalisation blocked: FAIL/);
  assert.match($("#qa-list").textContent, /exactly 150/);
});

test("corrects an earlier skip through the ledger with an audited reason", async () => {
  const entry = [...$("#ledger").children].find((item) => item.textContent.includes("SKIPPED"));
  entry.querySelector("button").click();
  assert.equal($("#correction-form").hidden, false);
  $("#correction-status").value = "NEEDS_REVIEW";
  $("#correction-note").value = "Validator asked for a second look";
  $("#correction-form").dispatchEvent(new panel.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(status(), /corrected to NEEDS_REVIEW/);
  assert.equal($("#review-count").textContent, "1");
  assert.equal($("#skipped-count").textContent, "0");
  assert.deepEqual(facebook.interactions, [], "the panel never caused page interaction");
});

test("keyboard shortcut messages trigger the same human actions", async () => {
  for (const listener of panelListeners) listener({ type: "TILLIT_SHORTCUT", command: "review-current" }, {});
  await settle();
  assert.match(status(), /NEEDS_REVIEW saved|Duplicate blocked/);
});

test("target can be typed or stepped with − / +, changed mid-run, and a reduced target finalises", async () => {
  const stepButton = (input, step) => $(`.step[data-target="${input}"][data-step="${step}"]`);
  const shiftClick = (button) => button.dispatchEvent(new panel.window.MouseEvent("click", { bubbles: true, shiftKey: true }));

  $("#target-count").value = "3";
  stepButton("target-count", "-1").click();
  assert.equal($("#target-count").value, "2");
  shiftClick(stepButton("target-count", "1"));
  assert.equal($("#target-count").value, "12", "Shift steps by 10");
  $("#target-count").value = "2";
  $("#group-code").value = "GF_US_02";
  $("#new-run-form").dispatchEvent(new panel.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(status(), /^Started .*GF_US_02/);
  assert.equal($("#captured-count").textContent, "0 / 2");
  assert.equal($("#run-target").value, "2");
  assert.equal($("#save-target").disabled, true);

  const media = [...$("#post-select").options].find((option) => option.textContent.includes("/posts/202/"));
  $("#post-select").value = media.value;
  $("#post-select").dispatchEvent(new panel.window.Event("change"));
  await click("#capture");
  assert.equal($("#captured-count").textContent, "1 / 2");
  await click("#finalise");
  assert.match($("#qa-list").textContent, /exactly 2 captured posts/);

  shiftClick(stepButton("run-target", "-1"));
  assert.equal($("#run-target").value, "1", "stepping never goes below the posts already captured");
  $("#run-target").value = "0";
  $("#run-target").dispatchEvent(new panel.window.Event("input", { bubbles: true }));
  $("#run-target-form").dispatchEvent(new panel.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(status(), /whole number from 1 to 10000/);
  $("#run-target").value = "1";
  $("#run-target").dispatchEvent(new panel.window.Event("input", { bubbles: true }));
  assert.equal($("#save-target").disabled, false);
  $("#run-target-form").dispatchEvent(new panel.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(status(), /Target changed 2 → 1\. The target is reached/);
  assert.equal($("#captured-count").textContent, "1 / 1");
  assert.equal($("#progress-percent").textContent, "100.0%");

  const before = downloads.length;
  await click("#finalise");
  assert.match(status(), /passed final QA/);
  assert.equal(downloads.length, before + 1);
  assert.doesNotMatch(downloads.at(-1).filename, /CHECKPOINT/);
  assert.equal($("#run-target").disabled, true, "target is locked once finalised");
});
