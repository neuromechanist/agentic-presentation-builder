/**
 * Slide Overview Mode
 * Renders a responsive, scrollable multi-column thumbnail grid over the deck.
 */

const SVG_URL_ATTRS = [
  "marker-start",
  "marker-mid",
  "marker-end",
  "clip-path",
  "filter",
  "fill",
  "stroke",
  "mask",
  "style",
];

const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

/**
 * Strip lightweight markdown formatting from raw slide text.
 * @param {string} text
 * @returns {string}
 */
function stripMarkdownText(text = "") {
  return String(text)
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_>]/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize whitespace in a candidate heading or text string.
 * @param {string} value
 * @returns {string}
 */
function normalizeTitleText(value) {
  if (typeof value !== "string") {
    return "";
  }

  return value.replace(/\s+/g, " ").trim();
}

/**
 * Extract the best fallback title from parsed slide JSON data.
 * @param {object|null} slideData
 * @returns {string}
 */
function extractTitleFromSlideData(slideData) {
  if (!slideData || typeof slideData !== "object") {
    return "";
  }

  const explicitTitle = normalizeTitleText(slideData.title);
  if (explicitTitle) {
    return explicitTitle;
  }

  const elements = Array.isArray(slideData.elements) ? slideData.elements : [];

  for (const element of elements) {
    if (element?.type !== "text" || typeof element.content !== "string") {
      continue;
    }

    const headingMatch = element.content.match(/^\s*#{1,6}\s+(.+)$/m);
    if (headingMatch) {
      const headingText = stripMarkdownText(headingMatch[1]);
      if (headingText) {
        return headingText;
      }
    }
  }

  for (const element of elements) {
    if (element?.type !== "text" || typeof element.content !== "string") {
      continue;
    }

    const firstLine = element.content
      .split(/\r?\n/)
      .map((line) => stripMarkdownText(line))
      .find(Boolean);

    if (firstLine) {
      return firstLine;
    }
  }

  return "";
}

/**
 * Derive a display title for an overview card.
 * Priority: data-slide-title -> slideData.title -> first heading -> first text element -> "Slide N".
 *
 * Accepts either (sectionEl, index, slideData) or (slideData, index).
 *
 * @param {Element|object|null} sectionOrSlide
 * @param {number} [index=0]
 * @param {object|null} [slideData=null]
 * @returns {string}
 */
export function deriveOverviewSlideTitle(
  sectionOrSlide,
  index = 0,
  slideData = null,
) {
  const isElement =
    sectionOrSlide &&
    typeof sectionOrSlide === "object" &&
    (typeof sectionOrSlide.getAttribute === "function" ||
      typeof sectionOrSlide.querySelector === "function");

  const section = isElement ? sectionOrSlide : null;
  const resolvedSlideData =
    slideData ?? (!isElement && sectionOrSlide ? sectionOrSlide : null);

  const attrTitle = normalizeTitleText(
    section?.dataset?.slideTitle ||
      section?.getAttribute?.("data-slide-title") ||
      "",
  );
  if (attrTitle) {
    return attrTitle;
  }

  const explicitDataTitle = normalizeTitleText(resolvedSlideData?.title || "");
  if (explicitDataTitle) {
    return explicitDataTitle;
  }

  if (section && typeof section.querySelector === "function") {
    const heading = section.querySelector("h1, h2, h3, h4, h5, h6");
    const headingText = normalizeTitleText(heading?.textContent || "");
    if (headingText) {
      return headingText;
    }

    const textElement = section.querySelector(".text-element");
    const textContent = normalizeTitleText(textElement?.textContent || "");
    if (textContent) {
      return textContent;
    }
  }

  const fallbackFromData = extractTitleFromSlideData(resolvedSlideData);
  if (fallbackFromData) {
    return fallbackFromData;
  }

  return `Slide ${index + 1}`;
}

/**
 * Compute the CSS transform scale for a slide thumbnail viewport.
 *
 * @param {number} viewportWidth
 * @param {number} slideWidth
 * @param {number|null} [viewportHeight=null]
 * @param {number|null} [slideHeight=null]
 * @returns {number}
 */
export function computeThumbnailScale(
  viewportWidth,
  slideWidth,
  viewportHeight = null,
  slideHeight = null,
) {
  if (
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0 ||
    !Number.isFinite(slideWidth) ||
    slideWidth <= 0
  ) {
    return 0;
  }

  const scaleX = viewportWidth / slideWidth;

  if (
    Number.isFinite(viewportHeight) &&
    viewportHeight > 0 &&
    Number.isFinite(slideHeight) &&
    slideHeight > 0
  ) {
    return Math.min(scaleX, viewportHeight / slideHeight);
  }

  return scaleX;
}

const NON_EDITABLE_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

const CSS_NESTED_GROUP_AT_RULES =
  /^@(media|supports|layer|container|scope|document|starting-style)\b/i;

/**
 * Rewrite SVG element ID selectors inside inline `<style>` text without
 * corrupting hex color values inside declaration blocks (e.g. `stroke: #abc`).
 *
 * @param {string} cssText
 * @param {Map<string, string>} idMap
 * @param {(value: string) => string} replaceUrlRefs
 * @param {RegExp} styleIdPattern
 * @returns {string}
 */
function rewriteSvgStyleText(cssText, idMap, replaceUrlRefs, styleIdPattern) {
  const withUrls = replaceUrlRefs(cssText);
  const blockStack = [];
  let result = "";
  let selectorBuffer = "";

  const flushSelectorBuffer = () => {
    if (!selectorBuffer) {
      return;
    }
    result += selectorBuffer.replace(
      styleIdPattern,
      (_, id) => `#${idMap.get(id)}`,
    );
    selectorBuffer = "";
  };

  let i = 0;
  while (i < withUrls.length) {
    const inRuleBlock =
      blockStack.length > 0 && blockStack[blockStack.length - 1] === "rule";
    const ch = withUrls[i];
    const next = withUrls[i + 1];

    // Copy CSS comments verbatim
    if (ch === "/" && next === "*") {
      const endIdx = withUrls.indexOf("*/", i + 2);
      const comment =
        endIdx === -1 ? withUrls.slice(i) : withUrls.slice(i, endIdx + 2);
      if (inRuleBlock) {
        result += comment;
      } else {
        flushSelectorBuffer();
        result += comment;
      }
      i = endIdx === -1 ? withUrls.length : endIdx + 2;
      continue;
    }

    // Copy quoted strings verbatim
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < withUrls.length) {
        if (withUrls[j] === "\\") {
          j += 2;
          continue;
        }
        if (withUrls[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      const str = withUrls.slice(i, j);
      if (inRuleBlock) {
        result += str;
      } else {
        flushSelectorBuffer();
        result += str;
      }
      i = j;
      continue;
    }

    if (ch === "{") {
      if (inRuleBlock) {
        blockStack.push("rule");
        result += ch;
      } else {
        const preamble = selectorBuffer.trim();
        const isGroupAtRule = CSS_NESTED_GROUP_AT_RULES.test(preamble);
        flushSelectorBuffer();
        blockStack.push(isGroupAtRule ? "at-group" : "rule");
        result += ch;
      }
      i += 1;
      continue;
    }

    if (ch === "}") {
      if (!inRuleBlock) {
        flushSelectorBuffer();
      }
      blockStack.pop();
      result += ch;
      i += 1;
      continue;
    }

    if (inRuleBlock) {
      result += ch;
    } else if (ch === ";") {
      flushSelectorBuffer();
      result += ch;
    } else {
      selectorBuffer += ch;
    }

    i += 1;
  }

  flushSelectorBuffer();
  return result;
}
/**
 * Escape a string for safe inclusion in a regular expression.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrite all SVG element IDs and internal references under `root` with `prefix`
 * so cloned Mermaid diagrams and inline SVGs never collide with hidden source slides.
 *
 * @param {Element|null} root
 * @param {string} prefix
 * @returns {Map<string, string>} Map of original ID -> namespaced ID
 */
export function namespaceSvgIds(root, prefix) {
  const idMap = new Map();

  if (!root || !prefix) {
    return idMap;
  }

  const svgs = [];
  if (root.tagName && root.tagName.toLowerCase() === "svg") {
    svgs.push(root);
  }
  if (typeof root.querySelectorAll === "function") {
    svgs.push(...root.querySelectorAll("svg"));
  }

  if (svgs.length === 0) {
    return idMap;
  }

  const allNodes = [];
  svgs.forEach((svg) => {
    allNodes.push(svg);
    if (typeof svg.querySelectorAll === "function") {
      allNodes.push(...svg.querySelectorAll("*"));
    }
  });

  // First pass: collect and rename every SVG element id
  allNodes.forEach((node) => {
    const currentId = node.getAttribute?.("id");
    if (!currentId || currentId.startsWith(prefix)) {
      return;
    }

    const nextId = `${prefix}${currentId}`;
    idMap.set(currentId, nextId);
    node.setAttribute("id", nextId);
  });

  if (idMap.size === 0) {
    return idMap;
  }

  const replaceUrlRefs = (value) =>
    value.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g, (match, quote, id) => {
      const mapped = idMap.get(id);
      return mapped ? `url(${quote}#${mapped}${quote})` : match;
    });

  const sortedIds = Array.from(idMap.keys())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const styleIdPattern = new RegExp(
    `#(${sortedIds.join("|")})(?![A-Za-z0-9_-])`,
    "g",
  );

  // Second pass: update URL references, hrefs, ARIA IDREFs, and inline <style> rules
  allNodes.forEach((node) => {
    SVG_URL_ATTRS.forEach((attr) => {
      const value = node.getAttribute?.(attr);
      if (value && value.includes("#")) {
        const nextValue = replaceUrlRefs(value);
        if (nextValue !== value) {
          node.setAttribute(attr, nextValue);
        }
      }
    });

    const href = node.getAttribute?.("href");
    if (href && href.startsWith("#")) {
      const mapped = idMap.get(href.slice(1));
      if (mapped) {
        node.setAttribute("href", `#${mapped}`);
      }
    }

    const xlinkHrefNS = node.getAttributeNS?.(XLINK_NAMESPACE, "href");
    if (xlinkHrefNS && xlinkHrefNS.startsWith("#")) {
      const mapped = idMap.get(xlinkHrefNS.slice(1));
      if (mapped) {
        node.setAttributeNS(XLINK_NAMESPACE, "xlink:href", `#${mapped}`);
      }
    } else {
      const xlinkHref = node.getAttribute?.("xlink:href");
      if (xlinkHref && xlinkHref.startsWith("#")) {
        const mapped = idMap.get(xlinkHref.slice(1));
        if (mapped) {
          node.setAttribute("xlink:href", `#${mapped}`);
        }
      }
    }

    ["aria-labelledby", "aria-describedby"].forEach((attr) => {
      const value = node.getAttribute?.(attr);
      if (!value) {
        return;
      }

      const tokens = value.trim().split(/\s+/);
      let changed = false;
      const nextTokens = tokens.map((token) => {
        const mapped = idMap.get(token);
        if (mapped) {
          changed = true;
          return mapped;
        }
        return token;
      });

      if (changed) {
        node.setAttribute(attr, nextTokens.join(" "));
      }
    });

    if (node.tagName && node.tagName.toLowerCase() === "style") {
      const cssText = node.textContent || "";
      if (cssText) {
        const rewritten = rewriteSvgStyleText(
          cssText,
          idMap,
          replaceUrlRefs,
          styleIdPattern,
        );
        if (rewritten !== cssText) {
          node.textContent = rewritten;
        }
      }
    }
  });

  return idMap;
}

/**
 * Resolve a slide's `data-background` attribute into inline CSS background properties
 * suitable for an overview thumbnail viewport.
 *
 * @param {string|null|undefined} backgroundValue
 * @param {string} [fallbackBackground="var(--theme-background, #ffffff)"]
 * @returns {{ backgroundColor: string, backgroundImage: string, backgroundSize: string, backgroundPosition: string, backgroundRepeat: string }}
 */
export function resolveSlideBackgroundStyle(
  backgroundValue,
  fallbackBackground = "var(--theme-background, #ffffff)",
) {
  const trimmed =
    typeof backgroundValue === "string" ? backgroundValue.trim() : "";

  if (!trimmed) {
    return {
      backgroundColor: fallbackBackground,
      backgroundImage: "",
      backgroundSize: "",
      backgroundPosition: "",
      backgroundRepeat: "",
    };
  }

  if (/^(repeating-)?(linear|radial|conic)-gradient\(/i.test(trimmed)) {
    return {
      backgroundColor: fallbackBackground,
      backgroundImage: trimmed,
      backgroundSize: "cover",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    };
  }

  const isHexColor =
    /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed);
  const isColorFunction =
    /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\(/i.test(
      trimmed,
    );
  const isNamedColor = /^[a-z]+$/i.test(trimmed);

  if (isHexColor || isColorFunction || isNamedColor) {
    return {
      backgroundColor: trimmed,
      backgroundImage: "",
      backgroundSize: "",
      backgroundPosition: "",
      backgroundRepeat: "",
    };
  }

  const backgroundImage = /^url\(/i.test(trimmed)
    ? trimmed
    : `url("${trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;

  return {
    backgroundColor: fallbackBackground,
    backgroundImage,
    backgroundSize: "cover",
    backgroundPosition: "center",
    backgroundRepeat: "no-repeat",
  };
}

/**
 * Determine whether an event target belongs to an editable form control or contenteditable element.
 *
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
function isEditableTarget(target) {
  if (!target || typeof target !== "object") {
    return false;
  }

  const element = target.nodeType === 1 ? target : target.parentElement || null;
  if (!element) {
    return false;
  }

  if (element.isContentEditable) {
    return true;
  }

  const formControl = element.closest?.("input, textarea, select");
  if (formControl) {
    if (formControl.tagName?.toLowerCase() === "input") {
      const type = (formControl.getAttribute("type") || "text").toLowerCase();
      return !NON_EDITABLE_INPUT_TYPES.has(type);
    }
    return true;
  }

  const editableAncestor = element.closest?.("[contenteditable]");
  if (editableAncestor) {
    return editableAncestor.getAttribute("contenteditable") !== "false";
  }

  return false;
}

/**
 * Prepare a cloned slide <section> for display inside a scaled overview thumbnail.
 *
 * @param {Element} sourceSection
 * @param {number} index
 * @returns {Element}
 */
function cloneSlideSectionForOverview(sourceSection, index) {
  const clone = sourceSection.cloneNode(true);

  if (clone.id) {
    clone.setAttribute("data-overview-source-id", clone.id);
    clone.removeAttribute("id");
  }

  clone.removeAttribute("hidden");
  clone.removeAttribute("aria-hidden");
  clone.classList.remove("past", "future", "present");

  clone.style.display = "block";
  clone.style.visibility = "visible";
  clone.style.opacity = "1";
  clone.style.position = "relative";
  clone.style.top = "0";
  clone.style.left = "0";
  clone.style.transform = "none";
  clone.style.width = "100%";
  clone.style.height = "100%";

  clone.querySelectorAll(".fragment").forEach((fragment) => {
    fragment.style.opacity = "1";
    fragment.style.visibility = "visible";
    fragment.style.transform = "none";
  });

  clone.querySelectorAll(".image-element").forEach((figure) => {
    const frame = figure.querySelector(".image-frame");
    const img = figure.querySelector("img");
    const wasResponsiveSized = figure.dataset.responsiveSized === "true";

    if (img) {
      img.loading = "eager";
      img.setAttribute("loading", "eager");
      if (!wasResponsiveSized) {
        img.style.removeProperty("width");
        img.style.removeProperty("height");
      }
    }

    if (frame && !wasResponsiveSized) {
      const requestedWidth = frame.dataset.requestedWidth;
      const requestedHeight = frame.dataset.requestedHeight;

      if (requestedWidth && requestedWidth !== "auto") {
        frame.style.width = requestedWidth;
      } else {
        frame.style.removeProperty("width");
      }

      if (requestedHeight && requestedHeight !== "auto") {
        frame.style.height = requestedHeight;
      } else {
        frame.style.removeProperty("height");
      }

      frame.style.removeProperty("--image-frame-max-height");
    }
  });

  clone.querySelectorAll("img").forEach((img) => {
    img.loading = "eager";
    img.setAttribute("loading", "eager");
  });

  namespaceSvgIds(clone, `ov-${index}-`);

  return clone;
}

/**
 * Compute how many columns the CSS grid currently displays from card bounding rects.
 *
 * @param {Element[]} cards
 * @returns {number}
 */
function computeGridColumnCount(cards) {
  if (cards.length <= 1) {
    return 1;
  }

  const firstTop = Math.round(cards[0].getBoundingClientRect().top);
  let columns = 0;

  for (const card of cards) {
    if (
      Math.abs(Math.round(card.getBoundingClientRect().top) - firstTop) <= 4
    ) {
      columns += 1;
    } else {
      break;
    }
  }

  return Math.max(1, columns);
}

/**
 * Create and manage the Slide Overview modal grid.
 *
 * @param {object} options
 * @param {object} options.reveal - Reveal.js instance
 * @param {Element} options.slidesContainer - Primary `body > .reveal .slides` container
 * @param {{ width: number, height: number }} options.dimensions - Virtual slide dimensions
 * @param {Array<object>} [options.slidesData=[]] - Parsed slide data array for fallback titles
 * @param {(open: boolean) => void} [options.onStateChange] - Optional state change callback
 */
export function createSlideOverview({
  reveal,
  slidesContainer,
  dimensions,
  slidesData = [],
  onStateChange = null,
}) {
  const existingOverlay = document.getElementById("slide-overview-overlay");
  if (existingOverlay) {
    existingOverlay.remove();
  }

  const slideWidth =
    Number(dimensions?.width) > 0 ? Number(dimensions.width) : 1920;
  const slideHeight =
    Number(dimensions?.height) > 0 ? Number(dimensions.height) : 1080;

  const overlay = document.createElement("div");
  overlay.id = "slide-overview-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Slide overview");
  overlay.setAttribute("aria-hidden", "true");

  overlay.innerHTML = `
    <div class="overview-header">
      <div class="overview-header-title">
        <h2>Slide Overview</h2>
        <span class="overview-slide-count" data-overview-count>0 slides</span>
      </div>
      <div class="overview-header-actions">
        <span class="overview-shortcut-hint">Arrows to navigate &middot; Enter to jump &middot; Esc to close</span>
        <button type="button" class="overview-close-btn" aria-label="Close slide overview">&times;</button>
      </div>
    </div>
    <div class="overview-grid" data-overview-grid></div>
  `;

  document.body.appendChild(overlay);

  const countBadge = overlay.querySelector("[data-overview-count]");
  const grid = overlay.querySelector("[data-overview-grid]");
  const closeButton = overlay.querySelector(".overview-close-btn");

  let openState = false;
  let resizeObserver = null;
  let scaleFrameId = null;
  let previouslyFocusedElement = null;
  let inertedSiblings = [];

  function applyBackgroundInert() {
    inertedSiblings = [];
    Array.from(document.body.children).forEach((child) => {
      if (child === overlay) {
        return;
      }
      const tag = child.tagName?.toLowerCase();
      if (
        tag === "script" ||
        tag === "style" ||
        tag === "link" ||
        tag === "template"
      ) {
        return;
      }
      if (!child.inert) {
        child.inert = true;
        inertedSiblings.push(child);
      }
    });
  }

  function restoreBackgroundInert() {
    inertedSiblings.forEach((child) => {
      child.inert = false;
    });
    inertedSiblings = [];
  }

  function getRevealElement() {
    return (
      reveal?.getRevealElement?.() || document.querySelector("body > .reveal")
    );
  }

  function getCards() {
    return Array.from(grid.querySelectorAll(".overview-card"));
  }

  function updateThumbnailScales() {
    const viewports = grid.querySelectorAll(".overview-thumb-viewport");
    let firstScale = 0;

    viewports.forEach((viewport) => {
      const width =
        viewport.clientWidth || viewport.getBoundingClientRect().width;
      const scale = computeThumbnailScale(width, slideWidth);

      if (scale > 0) {
        viewport.style.setProperty("--overview-thumb-scale", String(scale));
        if (firstScale === 0) {
          firstScale = scale;
        }
      }
    });

    if (firstScale > 0) {
      grid.style.setProperty("--overview-thumb-scale", String(firstScale));
    }
  }

  function scheduleScaleUpdate() {
    if (scaleFrameId !== null) {
      cancelAnimationFrame(scaleFrameId);
    }

    scaleFrameId = requestAnimationFrame(() => {
      scaleFrameId = null;
      if (openState) {
        updateThumbnailScales();
      }
    });
  }

  function selectSlide(index) {
    close({ restoreFocus: false });
    if (typeof reveal?.slide === "function") {
      reveal.slide(index, 0);
    }
  }

  function buildCards() {
    grid.innerHTML = "";

    if (!slidesContainer) {
      return { cards: [], currentIndex: 0 };
    }

    // Force eager loading on all source images before cloning so thumbnails load immediately
    slidesContainer.querySelectorAll("img").forEach((img) => {
      img.loading = "eager";
      img.setAttribute("loading", "eager");
    });

    const sections = Array.from(slidesContainer.children).filter(
      (child) => child.tagName && child.tagName.toLowerCase() === "section",
    );
    const currentIndex = Math.max(
      0,
      Math.min(
        reveal?.getIndices?.()?.h ?? 0,
        Math.max(0, sections.length - 1),
      ),
    );

    if (countBadge) {
      countBadge.textContent = `${sections.length} slide${sections.length === 1 ? "" : "s"}`;
    }

    const fragment = document.createDocumentFragment();
    const cards = [];

    sections.forEach((section, index) => {
      const title = deriveOverviewSlideTitle(section, index, slidesData[index]);
      const card = document.createElement("div");
      card.className = "overview-card";
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.dataset.slideIndex = String(index);
      card.setAttribute("aria-label", `Slide ${index + 1}: ${title}`);

      if (index === currentIndex) {
        card.classList.add("is-current");
        card.setAttribute("aria-current", "true");
      }

      const viewport = document.createElement("div");
      viewport.className = "overview-thumb-viewport";
      viewport.style.aspectRatio = `${slideWidth} / ${slideHeight}`;

      const bgStyle = resolveSlideBackgroundStyle(
        section.getAttribute("data-background-image") ||
          section.getAttribute("data-background"),
      );
      viewport.style.backgroundColor = bgStyle.backgroundColor;
      if (bgStyle.backgroundImage) {
        viewport.style.backgroundImage = bgStyle.backgroundImage;
        viewport.style.backgroundSize = bgStyle.backgroundSize;
        viewport.style.backgroundPosition = bgStyle.backgroundPosition;
        viewport.style.backgroundRepeat = bgStyle.backgroundRepeat;
      }

      const stage = document.createElement("div");
      stage.className = "overview-thumb-stage reveal";
      stage.inert = true;
      stage.setAttribute("inert", "");
      stage.setAttribute("aria-hidden", "true");
      stage.style.width = `${slideWidth}px`;
      stage.style.height = `${slideHeight}px`;
      stage.style.setProperty("--overview-slide-width", `${slideWidth}px`);
      stage.style.setProperty("--overview-slide-height", `${slideHeight}px`);

      const slidesWrapper = document.createElement("div");
      slidesWrapper.className = "slides";
      slidesWrapper.appendChild(cloneSlideSectionForOverview(section, index));

      stage.appendChild(slidesWrapper);
      viewport.appendChild(stage);

      const meta = document.createElement("div");
      meta.className = "overview-card-meta";

      const numberBadge = document.createElement("span");
      numberBadge.className = "overview-card-number";
      numberBadge.textContent = String(index + 1);

      const titleSpan = document.createElement("span");
      titleSpan.className = "overview-card-title";
      titleSpan.textContent = title;
      titleSpan.title = title;

      meta.appendChild(numberBadge);
      meta.appendChild(titleSpan);

      card.appendChild(viewport);
      card.appendChild(meta);

      card.addEventListener("click", (event) => {
        event.stopPropagation();
        selectSlide(index);
      });

      fragment.appendChild(card);
      cards.push(card);
    });

    grid.appendChild(fragment);
    return { cards, currentIndex };
  }

  function handleKeydown(event) {
    if (
      !openState ||
      event.defaultPrevented ||
      isEditableTarget(event.target)
    ) {
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    const key = event.key;

    if (key === "Tab") {
      const focusables = [closeButton, ...getCards()].filter(Boolean);
      if (focusables.length > 0) {
        const currentIdx = focusables.indexOf(document.activeElement);
        if (event.shiftKey) {
          if (currentIdx <= 0) {
            event.preventDefault();
            event.stopPropagation();
            focusables[focusables.length - 1].focus();
          }
        } else if (currentIdx === focusables.length - 1 || currentIdx === -1) {
          event.preventDefault();
          event.stopPropagation();
          focusables[0].focus();
        }
      }
      return;
    }

    if (key === "Escape" || key.toLowerCase() === "o") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close();
      return;
    }

    const cards = getCards();

    if (key === "Enter" || key === " ") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (document.activeElement === closeButton) {
        close();
        return;
      }

      if (cards.length === 0) {
        return;
      }

      const activeCard = document.activeElement?.closest?.(".overview-card");
      const activeIndex = activeCard ? cards.indexOf(activeCard) : -1;
      const targetIndex =
        activeIndex >= 0
          ? activeIndex
          : Math.max(0, reveal?.getIndices?.()?.h ?? 0);
      selectSlide(targetIndex);
      return;
    }

    if (cards.length > 0) {
      const activeCard = document.activeElement?.closest?.(".overview-card");
      const activeIndex = activeCard ? cards.indexOf(activeCard) : -1;
      const baseIndex =
        activeIndex >= 0
          ? activeIndex
          : Math.max(0, reveal?.getIndices?.()?.h ?? 0);
      let nextIndex = null;

      switch (key) {
        case "ArrowRight":
          nextIndex = Math.min(cards.length - 1, baseIndex + 1);
          break;
        case "ArrowLeft":
          nextIndex = Math.max(0, baseIndex - 1);
          break;
        case "ArrowDown": {
          const columns = computeGridColumnCount(cards);
          nextIndex = Math.min(cards.length - 1, baseIndex + columns);
          break;
        }
        case "ArrowUp": {
          const columns = computeGridColumnCount(cards);
          nextIndex = Math.max(0, baseIndex - columns);
          break;
        }
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = cards.length - 1;
          break;
        default:
          break;
      }

      if (nextIndex !== null && cards[nextIndex]) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        cards[nextIndex].focus();
        cards[nextIndex].scrollIntoView({ block: "nearest" });
        return;
      }
    }

    // Default-deny: block all other unmodified keys from leaking to Reveal or app shortcuts
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function handleWindowResize() {
    if (openState) {
      scheduleScaleUpdate();
    }
  }

  function open() {
    if (openState) {
      return;
    }

    previouslyFocusedElement = document.activeElement;
    let built;

    try {
      built = buildCards();
    } catch (error) {
      grid.innerHTML = "";
      previouslyFocusedElement = null;
      throw error;
    }

    const { cards, currentIndex } = built;

    try {
      openState = true;
      document.body.dataset.overviewOpen = "true";

      applyBackgroundInert();

      overlay.classList.add("visible");
      overlay.setAttribute("aria-hidden", "false");

      updateThumbnailScales();
      scheduleScaleUpdate();

      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(() => {
          if (openState) {
            updateThumbnailScales();
          }
        });
        resizeObserver.observe(grid);
      }

      window.addEventListener("resize", handleWindowResize);
      document.addEventListener("keydown", handleKeydown, true);

      const currentCard = cards[currentIndex] || cards[0] || null;
      if (currentCard) {
        currentCard.scrollIntoView({ block: "nearest" });
        currentCard.focus({ preventScroll: true });
      }
    } catch (error) {
      close({ restoreFocus: false });
      throw error;
    }

    const revealElement = getRevealElement();
    if (revealElement) {
      revealElement.dispatchEvent(
        new CustomEvent("overviewshown", {
          bubbles: true,
          detail: { indexh: currentIndex },
        }),
      );
    }

    onStateChange?.(true);
  }

  function close({ restoreFocus = true } = {}) {
    if (!openState) {
      return;
    }

    openState = false;

    if (scaleFrameId !== null) {
      cancelAnimationFrame(scaleFrameId);
      scaleFrameId = null;
    }

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    window.removeEventListener("resize", handleWindowResize);
    document.removeEventListener("keydown", handleKeydown, true);

    overlay.classList.remove("visible");
    overlay.setAttribute("aria-hidden", "true");
    grid.innerHTML = "";
    delete document.body.dataset.overviewOpen;

    restoreBackgroundInert();

    if (
      restoreFocus &&
      previouslyFocusedElement &&
      typeof previouslyFocusedElement.focus === "function" &&
      document.contains(previouslyFocusedElement) &&
      previouslyFocusedElement !== document.body
    ) {
      previouslyFocusedElement.focus();
    } else if (overlay.contains(document.activeElement)) {
      document.activeElement.blur?.();
    }
    previouslyFocusedElement = null;

    const revealElement = getRevealElement();
    if (revealElement) {
      revealElement.dispatchEvent(
        new CustomEvent("overviewhidden", {
          bubbles: true,
          detail: { indexh: reveal?.getIndices?.()?.h ?? 0 },
        }),
      );
    }

    onStateChange?.(false);
  }

  function toggle() {
    if (openState) {
      close();
    } else {
      open();
    }
  }

  function isOpen() {
    return openState;
  }

  function destroy() {
    close({ restoreFocus: false });
    overlay.remove();
  }

  closeButton.addEventListener("click", (event) => {
    event.stopPropagation();
    close();
  });

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay || event.target === grid) {
      close();
    }
  });

  return {
    open,
    close,
    toggle,
    isOpen,
    destroy,
    overlay,
  };
}
