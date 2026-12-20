// Loads the real content scripts into a jsdom page built from a sanitised HTML fixture.
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const scripts = {
  detector: await read("../../content/detector.js"),
  extractor: await read("../../content/extractor.js"),
  overlay: await read("../../content/overlay.js")
};

export const fixture = (name) => read(`../fixtures/layouts/${name}`);

export function loadPage(html, url, { overlay = false } = {}) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  installLayoutShim(window);
  const messages = [];
  const listeners = [];
  const interactions = [];
  // Any automated interaction with the page would be a compliance failure; record it so tests can assert none.
  window.HTMLElement.prototype.click = function click() { interactions.push(["click", this.outerHTML.slice(0, 60)]); };
  window.Element.prototype.scrollIntoView = function scrollIntoView() { interactions.push(["scrollIntoView"]); };
  window.scrollTo = () => interactions.push(["scrollTo"]);
  window.scrollBy = () => interactions.push(["scrollBy"]);
  window.chrome = {
    runtime: {
      id: "test-extension",
      lastError: undefined,
      sendMessage(message, callback) { messages.push(message); callback?.({ ok: true }); },
      onMessage: { addListener: (listener) => listeners.push(listener) }
    }
  };
  window.eval(scripts.detector);
  window.eval(scripts.extractor);
  if (overlay) window.eval(scripts.overlay);
  const send = (message) => new Promise((resolve) => {
    for (const listener of listeners) listener(message, {}, resolve);
  });
  return { window, document: window.document, messages, interactions, send };
}

// jsdom has no layout: give elements rectangles from data-top/data-height on themselves or an ancestor.
function installLayoutShim(window) {
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    configurable: true,
    get() { return this.textContent; }
  });
  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const width = Number(this.getAttribute("width"));
    const height = Number(this.getAttribute("height"));
    if (width && height) return { top: 10, left: 10, bottom: 10 + height, right: 10 + width, width, height };
    const box = this.closest("[data-top]");
    const top = box ? Number(box.dataset.top) : 0;
    const boxHeight = box ? Number(box.dataset.height) : 100;
    return { top, left: 10, bottom: top + boxHeight, right: 610, width: 600, height: boxHeight };
  };
}
