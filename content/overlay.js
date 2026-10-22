(() => {
  // Visual-only overlay in a closed Shadow DOM. It never modifies Facebook content or triggers Facebook actions.
  const host = document.createElement("div");
  host.id = "tillit-overlay-host";
  const shadow = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = [
    ":host{all:initial}",
    ".badge{position:fixed;z-index:2147483647;padding:3px 7px;border-radius:5px;background:#165d50;color:#fff;font:600 11px/1.2 system-ui,sans-serif;pointer-events:none;box-shadow:0 1px 5px #0005}",
    ".badge[data-status='CAPTURED'],.badge[data-status='RECAPTURED']{background:#176b43}",
    ".badge[data-status='SKIPPED']{background:#6a6872}",
    ".badge[data-status='NEEDS_REVIEW']{background:#a36500}",
    ".focus{position:fixed;z-index:2147483646;border:2px dashed #165d50;border-radius:8px;pointer-events:none}"
  ].join("");
  shadow.append(style);

  let statuses = new Map();
  let selectedCandidate = "";
  let refreshTimer;
  let lastUrl = location.href;

  const serialise = (posts) => posts.map(({ index, candidate_id, focused, in_dialog, preview }) => ({
    index, candidate_id, focused, in_dialog, ...preview
  }));

  const pageState = (posts) => ({
    supported: window.TilliTPageDetector.isGroupPage(),
    group_name: window.TilliTPageDetector.getGroupName(),
    group_url: window.location.href,
    posts: serialise(posts)
  });

  function safeSend(message) {
    try {
      if (!chrome.runtime?.id) throw new Error("Extension context invalidated.");
      chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
    } catch {
      // The extension was reloaded or removed; stop observing this page.
      observer.disconnect();
      host.remove();
    }
  }

  const postState = () => {
    const supported = window.TilliTPageDetector.isGroupPage();
    const posts = supported ? window.TilliTPageDetector.detectPosts() : [];
    if (supported && !host.isConnected) document.documentElement.append(host);
    if (!supported && host.isConnected) host.remove();
    safeSend({ type: "TILLIT_PAGE_CHANGED", payload: pageState(posts) });
    renderBadges(posts);
  };

  function renderBadges(posts) {
    for (const node of shadow.querySelectorAll(".badge, .focus")) node.remove();
    const highlighted = posts.find((post) => post.candidate_id === selectedCandidate) || posts.find((post) => post.focused);
    for (const post of posts) {
      const rect = post.element.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
      if (post === highlighted) {
        const focus = document.createElement("div");
        focus.className = "focus";
        Object.assign(focus.style, {
          top: `${Math.max(0, rect.top - 3)}px`,
          left: `${Math.max(0, rect.left - 3)}px`,
          width: `${Math.max(0, rect.width + 6)}px`,
          height: `${Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0) + 6)}px`
        });
        shadow.append(focus);
      }
      const status = statuses.get(post.preview.source_url) || "NEW";
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.dataset.status = status.split(" ")[0];
      badge.textContent = status === "NEEDS_REVIEW" ? "REVIEW" : status;
      badge.style.top = `${Math.max(4, rect.top + 6)}px`;
      badge.style.left = `${Math.min(innerWidth - 120, Math.max(4, rect.right - 118))}px`;
      shadow.append(badge);
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TILLIT_GET_PAGE_STATE") {
      const posts = window.TilliTPageDetector.isGroupPage() ? window.TilliTPageDetector.detectPosts() : [];
      sendResponse({ ok: true, ...pageState(posts) });
      return false;
    }
    if (message?.type === "TILLIT_EXTRACT_POST") {
      const post = window.TilliTPageDetector.detectPosts().find((item) => item.candidate_id === message.candidate_id);
      if (!post) {
        sendResponse({ ok: false, error: "Selected post is no longer present. Bring it into view and refresh detections." });
      } else {
        const extracted = window.TilliTPageExtractor.extractPost(post.element);
        extracted.parser_strategies = [...new Set([...post.preview.parser_strategies, ...extracted.parser_strategies])];
        sendResponse({ ok: true, post: extracted });
      }
      return false;
    }
    if (message?.type === "TILLIT_SET_BADGES") {
      statuses = new Map(message.statuses || []);
      selectedCandidate = message.selected_candidate || "";
      postState();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  const schedule = (delay) => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(postState, delay);
  };
  // Observation only refreshes detection/badges. It never causes clicks, scrolling or collection.
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      schedule(50);
    } else {
      schedule(300);
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("scroll", () => schedule(120), { passive: true });
  window.addEventListener("resize", () => schedule(120), { passive: true });
  window.addEventListener("popstate", () => schedule(50));
  postState();
})();
