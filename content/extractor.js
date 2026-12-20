(() => {
  // Facebook DOM boundary. Everything here reads the already-loaded DOM only: no clicks, scrolling or requests.
  // Each critical field has a primary and fallback strategy; the strategy that succeeded is recorded.
  const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
  const postLinkPattern = /\/groups\/[^/]+\/(?:posts|permalink)\/|story_fbid=|\/permalink\.php/i;
  const MESSAGE_SELECTOR = '[data-ad-preview="message"], [data-ad-comet-preview="message"]';
  const COMMENT_SELECTOR = '[role="article"]';
  const CONTROL_SELECTOR = "button, [role='button']";
  const BODY_SEE_MORE = /^(see more|show more)$/i;
  const COLLAPSED_THREAD = /view (?:all )?(?:\d+ )?(?:more |previous )?(?:comments?|repl(?:y|ies))|(?:see|load|show) (?:more|previous) (?:comments?|repl(?:y|ies))|^\d+ (?:more )?repl(?:y|ies)$|^\d+ more comments?$/i;
  const SORT_LABEL = /^(most relevant|newest|all comments|top comments|oldest)\b/i;
  const RELEVANCE_SORT = /most relevant|top comments/i;
  const UNAVAILABLE = /this (?:comment|content) (?:isn't|is not|is no longer) available|comment (?:is unavailable|has been deleted|was deleted)|this comment has been deleted/i;
  const TIME_TEXT = /^(?:just now|yesterday\b.*|\d+\s*(?:s|m|min|mins|h|hr|hrs|d|w|y|yr|yrs)|\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|years?)(?: ago)?)$|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}:\d{2}\b/i;

  const textOf = (node) => clean(node?.innerText || node?.textContent);
  const labelOf = (node) => clean(node?.textContent || node?.getAttribute?.("aria-label"));

  // True when `node` belongs to a comment (a nested article) inside `root` rather than to `root` itself.
  function insideNestedArticle(node, root) {
    let current = node.parentElement;
    while (current && current !== root) {
      if (current.getAttribute?.("role") === "article" || current.tagName === "ARTICLE") return true;
      current = current.parentElement;
    }
    return false;
  }

  const own = (root, selector) => [...root.querySelectorAll(selector)].filter((node) => !insideNestedArticle(node, root));

  function extractPost(element, { preview = false } = {}) {
    const warnings = [];
    const criticalWarnings = [];
    const strategies = [];

    const source = extractSource(element);
    if (source.strategy) strategies.push(source.strategy);
    const sourceUrl = source.url;
    const postId = extractPostId(sourceUrl);
    if (!sourceUrl) {
      warnings.push("No stable post permalink was confidently detected.");
      criticalWarnings.push("No stable post URL or ID was detected; a documented exception is required.");
    }

    const body = extractBody(element);
    if (body.strategy) strategies.push(body.strategy);
    else if (!preview) warnings.push("Post text boundary was not confidently detected.");
    const postText = body.text;

    const mediaOnly = !postText && hasSubstantiveMedia(element);
    const links = [...new Set(own(element, "a[href]").map((link) => safeExternalLink(link.href)).filter(Boolean))];

    const time = extractVisibleTime(element, source.anchor);
    if (time.strategy) strategies.push(time.strategy);
    const counts = extractCommentCounts(element);
    if (counts.warning) warnings.push(counts.warning);

    const controls = [...element.querySelectorAll(CONTROL_SELECTOR)].map((node) => ({ node, label: labelOf(node) }));
    // "See more" inside a comment is a collapsed thread control; only the post's own one truncates the body.
    const bodySeeMore = controls.filter(({ node, label }) => BODY_SEE_MORE.test(label) && !insideNestedArticle(node, element));
    const commentSeeMore = controls.filter(({ node, label }) => BODY_SEE_MORE.test(label) && insideNestedArticle(node, element));
    const collapsedThread = controls.filter(({ label }) => COLLAPSED_THREAD.test(label));
    const collapsedCount = bodySeeMore.length + commentSeeMore.length + collapsedThread.length;
    const seeMore = bodySeeMore.length > 0;
    const sortControl = controls.find(({ label }) => SORT_LABEL.test(label));
    const sort = sortControl ? sortControl.label : null;
    if (sort && RELEVANCE_SORT.test(sort)) warnings.push(`Comment sort may be relevance-ranked: ${sort}.`);
    if (collapsedThread.length || commentSeeMore.length) {
      warnings.push(`${collapsedThread.length + commentSeeMore.length} collapsed comment/reply controls remain.`);
    }
    if (seeMore) {
      warnings.push("Post body still has an unexpanded See more control.");
      criticalWarnings.push("Post body text may be truncated (See more not expanded).");
    }

    const thread = extractComments(element);
    strategies.push(...thread.strategies);
    warnings.push(...thread.warnings);
    const comments = thread.comments;
    const capturedTotal = comments.length;
    if (!comments.length && counts.reported !== null && counts.reported > 0) {
      warnings.push("No comment text was confidently extracted from the loaded DOM.");
    }
    const reportedExceedsCaptured = counts.reported !== null && counts.reported > capturedTotal;
    if (reportedExceedsCaptured) {
      warnings.push(`Facebook reports ${counts.reported} comments; ${capturedTotal} comments/replies are loaded.`);
    }

    const data = {
      source_url: sourceUrl,
      post_id: postId,
      post_time_visible: time.text,
      post_text: postText,
      media_only: mediaOnly,
      outbound_links: links,
      reported_comment_count: counts.reported,
      captured_top_level_comments: comments.filter((comment) => comment.depth === 0).length,
      captured_replies: comments.filter((comment) => comment.depth > 0).length,
      comments,
      collapsed_controls_detected: collapsedCount,
      body_see_more_detected: seeMore,
      detected_comment_sort: sort,
      partial_thread: collapsedThread.length + commentSeeMore.length > 0 || reportedExceedsCaptured,
      warnings,
      critical_warnings: criticalWarnings,
      parser_strategies: [...new Set(strategies)],
      post_text_length: postText.length
    };
    if (preview) {
      return {
        source_url: data.source_url,
        post_id: data.post_id,
        post_time_visible: data.post_time_visible,
        post_text_length: data.post_text_length,
        media_only: data.media_only,
        outbound_link_count: links.length,
        reported_comment_count: counts.reported,
        captured_top_level_comments: data.captured_top_level_comments,
        captured_replies: data.captured_replies,
        collapsed_controls_detected: collapsedCount,
        body_see_more_detected: seeMore,
        detected_comment_sort: sort,
        partial_thread: data.partial_thread,
        warnings: data.warnings,
        critical_warnings: data.critical_warnings,
        parser_strategies: data.parser_strategies
      };
    }
    return data;
  }

  function extractSource(element) {
    const postLinks = own(element, "a[href]").filter((link) => postLinkPattern.test(link.href));
    // Primary: a post link that is not a comment deep-link. Fallback: strip comment_id from a comment link.
    const direct = postLinks.find((link) => !/[?&]comment_id=/i.test(link.href));
    if (direct) return { url: canonicalPostUrl(direct.href), anchor: direct, strategy: "source:post-permalink" };
    if (postLinks[0]) return { url: canonicalPostUrl(postLinks[0].href), anchor: postLinks[0], strategy: "source:comment-link-stripped" };
    // On a permalink page the post itself may carry no self-link; the page URL is then the source.
    if (/\/groups\/[^/]+\/(?:posts|permalink)\//i.test(location.pathname) && !element.closest('[role="dialog"]')) {
      return { url: canonicalPostUrl(location.href), anchor: null, strategy: "source:page-permalink" };
    }
    return { url: null, anchor: null, strategy: null };
  }

  function extractBody(element) {
    const messageNodes = own(element, MESSAGE_SELECTOR)
      .filter((node, _index, all) => !all.some((other) => other !== node && other.contains(node)));
    if (messageNodes.length) {
      return { text: clean(messageNodes.map(textOf).filter(Boolean).join("\n")), strategy: "body:message-container" };
    }
    return { text: "", strategy: null };
  }

  function extractVisibleTime(element, permalinkAnchor) {
    const timeNode = own(element, "time")[0];
    if (textOf(timeNode)) return { text: textOf(timeNode), strategy: "time:time-element" };
    // Facebook commonly renders the timestamp as the visible text/label of the permalink anchor.
    for (const candidate of [permalinkAnchor, ...own(element, "a[href]").filter((link) => postLinkPattern.test(link.href))]) {
      if (!candidate) continue;
      for (const value of [textOf(candidate), clean(candidate.getAttribute("aria-label"))]) {
        if (value && value.length <= 60 && TIME_TEXT.test(value)) return { text: value, strategy: "time:permalink-text" };
      }
    }
    return { text: null, strategy: null };
  }

  function hasSubstantiveMedia(post) {
    return own(post, "video,img,[role='img']").some((media) => {
      if (media.tagName === "VIDEO") return true;
      const parentLink = media.closest("a[href]");
      if (parentLink && isProfileLink(parentLink.href)) return false;
      const rect = media.getBoundingClientRect();
      const width = Math.max(rect.width || 0, Number(media.width) || 0);
      const height = Math.max(rect.height || 0, Number(media.height) || 0);
      return width >= 100 && height >= 100;
    });
  }

  function isProfileLink(value) {
    try {
      const url = new URL(value, location.href);
      return /^\/(?:profile(?:\.php)?|people)(?:\/|$)/i.test(url.pathname) || /\/groups\/[^/]+\/user\//i.test(url.pathname);
    } catch {
      return false;
    }
  }

  // Comments are nested articles in document (= thread) order. Author names/links are never read for persistence:
  // text is taken from message containers or dir="auto" blocks that are not inside links.
  function extractComments(post) {
    const containers = [...post.querySelectorAll(COMMENT_SELECTOR)].filter((node) => node !== post);
    const comments = [];
    const strategies = new Set();
    const warnings = [];
    const lastAtDepth = [];
    let missingText = 0;
    let missingParent = 0;
    for (const [index, container] of containers.entries()) {
      const depth = commentDepth(container, post);
      const text = commentText(container);
      if (text.strategy) strategies.add(text.strategy);
      const unavailable = UNAVAILABLE.test(text.value) || (!text.value && UNAVAILABLE.test(ownText(container)));
      if (!text.value && !unavailable) {
        missingText += 1;
        continue;
      }
      const id = `loaded-${index + 1}`;
      const parent = depth > 0 ? lastAtDepth[depth - 1] || null : null;
      if (depth > 0 && !parent) missingParent += 1;
      lastAtDepth[depth] = id;
      lastAtDepth.length = depth + 1;
      comments.push({
        comment_id: id,
        parent_comment_id: parent,
        depth,
        text: text.value,
        reaction_count: reactionCount(container),
        unavailable
      });
    }
    if (missingText) warnings.push(`${missingText} loaded comment container(s) had no extractable text.`);
    if (missingParent) warnings.push(`${missingParent} reply/replies had no detectable parent comment.`);
    return { comments, strategies: [...strategies], warnings };
  }

  function commentDepth(container, post) {
    let articleDepth = 0;
    let listDepth = 0;
    let node = container.parentElement;
    while (node && node !== post) {
      if (node.getAttribute?.("role") === "article" || node.tagName === "ARTICLE") articleDepth += 1;
      if (node.tagName === "LI" || node.getAttribute?.("role") === "listitem") listDepth += 1;
      node = node.parentElement;
    }
    // Replies are either nested inside the parent comment article or rendered in a nested list beside it.
    return Math.max(articleDepth, listDepth - 1, 0);
  }

  function commentText(container) {
    const message = own(container, '[data-ad-comet-preview="message"], [data-ad-preview="message"]')[0];
    if (textOf(message)) return { value: textOf(message), strategy: "comment:message-container" };
    const blocks = own(container, '[dir="auto"]')
      .filter((node) => !node.closest("a[href]") || !container.contains(node.closest("a[href]")))
      .filter((node, _index, all) => !all.some((other) => other !== node && other.contains(node)));
    const value = clean(blocks.map(textOf).filter(Boolean).join("\n"));
    return value ? { value, strategy: "comment:dir-auto-fallback" } : { value: "", strategy: null };
  }

  function ownText(container) {
    return clean([...container.childNodes || []].map((node) =>
      node.nodeType === 1 && (node.getAttribute("role") === "article" || node.tagName === "ARTICLE") ? "" : node.textContent
    ).join(" "));
  }

  function reactionCount(container) {
    for (const node of own(container, "[aria-label]")) {
      const match = clean(node.getAttribute("aria-label")).match(/^(\d[\d,]*)\s+reactions?\b/i);
      if (match) return Number(match[1].replace(/,/g, ""));
    }
    return null;
  }

  function extractCommentCounts(element) {
    // Primary: a post-level control/label whose whole text is the count. Never scans comment bodies.
    const pattern = /^(\d[\d,.]*)\s*([KM])?\s+comments?$/i;
    for (const node of element.querySelectorAll("span, div, a, [role='button']")) {
      const raw = node.textContent || node.getAttribute("aria-label") || "";
      if (raw.length > 40) continue;
      const value = clean(raw);
      const match = value.match(pattern);
      if (!match || insideNestedArticle(node, element)) continue;
      const number = Number(match[1].replace(/,/g, ""));
      if (!Number.isFinite(number)) continue;
      if (match[2]) {
        const multiplier = match[2].toUpperCase() === "K" ? 1000 : 1000000;
        return { reported: Math.round(number * multiplier), warning: `Reported comment count is abbreviated by Facebook (${value}); value is approximate.` };
      }
      return { reported: number, warning: null };
    }
    return { reported: null, warning: null };
  }

  function canonicalPostUrl(value) {
    try {
      const url = new URL(value, location.href);
      if (url.protocol !== "https:" || !/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      url.hash = "";
      for (const key of [...url.searchParams.keys()]) {
        if (!["story_fbid", "id"].includes(key)) url.searchParams.delete(key);
      }
      return url.href;
    } catch {
      return null;
    }
  }

  function extractPostId(url) {
    if (!url) return null;
    try {
      const parsed = new URL(url);
      const storyId = parsed.searchParams.get("story_fbid");
      if (storyId) return storyId;
      return parsed.pathname.match(/\/(?:posts|permalink)\/([^/?]+)/)?.[1] || null;
    } catch {
      return null;
    }
  }

  function safeExternalLink(value) {
    try {
      const url = new URL(value);
      if (/(^|\.)facebook\.com$/i.test(url.hostname) && url.pathname === "/l.php") {
        const destination = url.searchParams.get("u");
        if (!destination) return null;
        return safeExternalLink(destination);
      }
      if (!["http:", "https:"].includes(url.protocol) || /(^|\.)(facebook\.com|fb\.com|fbcdn\.net|messenger\.com)$/i.test(url.hostname)) return null;
      // Facebook appends click-tracking parameters to outbound links.
      url.searchParams.delete("fbclid");
      return url.href;
    } catch {
      return null;
    }
  }

  window.TilliTPageExtractor = { extractPost, canonicalPostUrl };
})();
