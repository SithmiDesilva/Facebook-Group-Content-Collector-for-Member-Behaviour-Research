(() => {
  const candidateIds = new WeakMap();
  const POST_LINK = 'a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid="], a[href*="permalink.php"]';
  const MESSAGE = '[data-ad-preview="message"], [data-ad-comet-preview="message"]';
  const isGroupPage = () => /^\/groups\/[^/]+/.test(window.location.pathname);
  const getGroupName = () => document.querySelector("h1")?.innerText?.trim() || "";

  // Layered candidate strategies, strongest first. No generated CSS class names are used.
  const STRATEGIES = [
    ["detector:feed-unit", "[aria-posinset]"],
    ["detector:article", '[role="article"], article'],
    ["detector:dialog", '[role="dialog"]']
  ];

  const detectPosts = () => {
    const found = new Map();
    for (const [strategy, selector] of STRATEGIES) {
      for (const element of document.querySelectorAll(selector)) {
        if (!found.has(element)) found.set(element, strategy);
      }
    }
    let candidates = [...found.entries()].filter(([element]) =>
      !element.closest("#tillit-overlay-host") &&
      isVisible(element) &&
      looksLikePost(element)
    );
    // Feed-unit and dialog wrappers give way to a post article inside them, so the article is the post root.
    candidates = candidates.filter(([element, strategy]) =>
      strategy === "detector:article" ||
      !candidates.some(([other, otherStrategy]) => otherStrategy === "detector:article" && element.contains(other))
    );
    // Keep the outermost post container; nested articles inside a post are its comments.
    candidates = candidates.filter(([element]) =>
      !candidates.some(([other]) => other !== element && other.contains(element))
    );
    // When a post is opened in a modal, the feed behind it is not the post under review.
    const inDialog = candidates.filter(([element]) => element.closest('[role="dialog"]'));
    if (inDialog.length) candidates = inDialog;

    const focusedElement = focusedCandidate(candidates.map(([element]) => element));
    return candidates.map(([element, strategy], index) => {
      if (!candidateIds.has(element)) candidateIds.set(element, crypto.randomUUID());
      const preview = window.TilliTPageExtractor.extractPost(element, { preview: true });
      preview.parser_strategies = [strategy, ...preview.parser_strategies];
      return {
        index,
        candidate_id: candidateIds.get(element),
        element,
        focused: element === focusedElement,
        in_dialog: Boolean(element.closest('[role="dialog"]')),
        preview
      };
    });
  };

  function looksLikePost(element) {
    if (element.querySelector(MESSAGE)) return true;
    const links = [...element.querySelectorAll(POST_LINK)];
    // Comment containers on permalink pages only link to the post with a comment_id.
    return links.some((link) => !/[?&]comment_id=/i.test(link.href));
  }

  // The post under review is the one crossing the viewport's reading line, else the one with most visible area.
  function focusedCandidate(elements) {
    const line = window.innerHeight * 0.35;
    const crossing = elements.find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top <= line && rect.bottom >= line;
    });
    if (crossing) return crossing;
    let best = null;
    let bestArea = 0;
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      const visibleHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
      if (visibleHeight > bestArea) {
        best = element;
        bestArea = visibleHeight;
      }
    }
    return best;
  }

  function isVisible(element) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.top < window.innerHeight &&
      rect.right > 0 && rect.left < window.innerWidth;
  }

  window.TilliTPageDetector = { isGroupPage, getGroupName, detectPosts };
})();
