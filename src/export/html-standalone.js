import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import katex from "katex";
import puppeteer from "puppeteer-core";
import { parsePresentation } from "../parser/index.js";
import { renderPresentation } from "../renderer/index.js";
import { resolveChromeExecutablePath } from "../utils/chrome.js";
import { startLocalPresentationServer } from "../utils/local-presentation-server.js";
import {
  getContentType,
  resolvePresentationAssetPath,
} from "../utils/present-cli.js";
import { namespaceSvgIds } from "../utils/slide-overview.js";
import { generateThemeCSS } from "../utils/theme.js";
import { validatePresentation } from "../validator/index.js";

const nodeRequire = createRequire(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STYLES_CSS_PATH = resolve(PACKAGE_ROOT, "src/styles.css");
const KATEX_CSS_PATH = nodeRequire.resolve("katex/dist/katex.min.css");
const KATEX_DIST_DIR = dirname(KATEX_CSS_PATH);
const PRISM_THEME_CSS_PATH = nodeRequire.resolve(
  "prismjs/themes/prism-tomorrow.css",
);

const ALLOWED_LOCAL_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".bmp",
  ".ico",
]);

const SVG_XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

const DEFAULT_PRISM_LANGUAGES = [
  "javascript",
  "typescript",
  "python",
  "java",
  "go",
  "rust",
  "json",
  "css",
  "markup",
];

const MATH_DELIMITERS = [
  { left: "$$", right: "$$", display: true },
  { left: "\\[", right: "\\]", display: true },
  { left: "$", right: "$", display: false },
  { left: "\\(", right: "\\)", display: false },
];

const IGNORED_MATH_TAGS = new Set([
  "CODE",
  "PRE",
  "SCRIPT",
  "STYLE",
  "TEXTAREA",
  "NOSCRIPT",
  "OPTION",
]);

let cachedStylesCss = null;
let cachedKatexCss = null;
let cachedPrismCss = null;
let cachedPrismRuntime = null;

/**
 * Export a presentation JSON file to a single self-contained standalone HTML file.
 * @param {object} options
 * @param {string} options.presentationPath - Path to source presentation JSON
 * @param {string} options.outputPath - Destination HTML file path
 * @param {string|null} [options.chromePath] - Optional explicit Chrome binary path for Mermaid capture
 * @param {string} [options.host] - Optional local server host for Mermaid capture
 * @param {number} [options.port] - Optional local server port for Mermaid capture
 * @param {number} [options.waitMs] - Optional wait delay for Mermaid capture
 * @returns {Promise<{ outputPath: string, warnings: string[] }>}
 */
export async function exportPresentationToHtml(options) {
  const resolvedPresentationPath = resolve(options.presentationPath);
  const resolvedOutputPath = resolve(options.outputPath);
  const rawJson = await readFile(resolvedPresentationPath, "utf-8");
  const presentationData = JSON.parse(rawJson);

  validateOrThrow(presentationData, resolvedPresentationPath);

  const warnings = [];
  let mermaidSvgs = null;

  if (presentationContainsMermaid(presentationData)) {
    const capture = await captureMermaidSvgs({
      chromePath: options.chromePath,
      host: options.host,
      port: options.port,
      presentationPath: resolvedPresentationPath,
      waitMs: options.waitMs,
    });
    mermaidSvgs = capture.svgs;
    if (capture.warning) {
      console.warn(`Warning: ${capture.warning}`);
      warnings.push(capture.warning);
    }
  }

  const built = await buildStandaloneHtml({
    presentationData,
    baseDir: dirname(resolvedPresentationPath),
    mermaidSvgs,
    presentationPath: resolvedPresentationPath,
  });

  for (const warning of built.warnings) {
    if (!warnings.includes(warning)) {
      warnings.push(warning);
    }
  }

  await mkdir(dirname(resolvedOutputPath), { recursive: true });
  await writeFile(resolvedOutputPath, built.html, "utf-8");

  return {
    outputPath: resolvedOutputPath,
    warnings,
  };
}

/**
 * Build a complete self-contained standalone HTML string from presentation JSON.
 * @param {object} params
 * @param {object} params.presentationData - Raw presentation JSON object
 * @param {string} [params.baseDir] - Directory for resolving relative local assets
 * @param {Array<string|null>|Map<number, string|null>|Record<number, string|null>|null} [params.mermaidSvgs]
 * @param {string|null} [params.presentationPath] - Optional source path for validation errors
 * @returns {Promise<{ html: string, warnings: string[] }>}
 */
export async function buildStandaloneHtml({
  presentationData,
  baseDir = process.cwd(),
  mermaidSvgs = null,
  presentationPath = null,
}) {
  validateOrThrow(presentationData, presentationPath);

  const warnings = [];
  const workingData = structuredClone(presentationData);
  await inlineLocalAssets(workingData, baseDir, warnings);

  const parsed = parsePresentation(workingData);
  const themeCSS = generateThemeCSS(
    parsed.metadata.theme,
    parsed.metadata.customTheme,
  );
  const rawSlidesHtml = renderPresentation(parsed);
  const dimensions = getAspectRatioDimensions(parsed.metadata.aspectRatio);

  const dom = new JSDOM(`<div id="apb-slides-root">${rawSlidesHtml}</div>`);
  const document = dom.window.document;
  const root = document.getElementById("apb-slides-root");

  // Strip speaker notes from exported standalone HTML so presenter notes never leak
  root.querySelectorAll("aside.notes").forEach((noteEl) => noteEl.remove());

  applyMermaidDiagrams(root, document, parsed.slides, mermaidSvgs, warnings);
  const hasMath = renderMathInDocument(root, document);
  const hasCode = highlightCodeInDocument(root);

  // Ensure inlined images decode eagerly in standalone HTML and overview thumbnails
  root.querySelectorAll("img").forEach((img) => {
    img.setAttribute("loading", "eager");
  });

  const processedSlidesHtml = root.innerHTML;
  const stylesCss = await loadStylesCss();
  const katexCss = hasMath ? await loadInlinedKatexCss() : "";
  const prismCss = hasCode ? await loadPrismCss() : "";
  const embeddedDeckData = stripSpeakerNotesFromDeck(presentationData);

  const html = assembleStandaloneDocument({
    dimensions,
    katexCss,
    metadata: parsed.metadata,
    originalPresentationData: embeddedDeckData,
    prismCss,
    slidesHtml: processedSlidesHtml,
    stylesCss,
    themeCSS,
  });

  return { html, warnings };
}

function stripSpeakerNotesFromDeck(presentationData) {
  const sanitized = structuredClone(presentationData);
  for (const slide of sanitized?.presentation?.slides || []) {
    delete slide.speakerNotes;
  }
  return sanitized;
}

function validateOrThrow(presentationData, presentationPath = null) {
  const validationResult = validatePresentation(presentationData);
  if (!validationResult.valid) {
    const message = presentationPath
      ? `Presentation validation failed for ${presentationPath}`
      : "Presentation validation failed";
    const error = new Error(message);
    error.validationResult = validationResult;
    if (presentationPath) {
      error.presentationPath = presentationPath;
    }
    throw error;
  }
}

function presentationContainsMermaid(data) {
  const slides = data?.presentation?.slides || [];
  return slides.some((slide) =>
    (slide.elements || []).some((el) => el.type === "mermaid"),
  );
}

function getAspectRatioDimensions(aspectRatio) {
  if (aspectRatio === "4:3") {
    return { width: 1024, height: 768 };
  }
  return { width: 1920, height: 1080 };
}

async function inlineLocalAssets(presentationData, baseDir, warnings) {
  const cache = new Map();

  const brandingLogo =
    presentationData.presentation?.metadata?.branding?.logo;
  if (brandingLogo?.src) {
    brandingLogo.src = await inlineAssetReference(
      brandingLogo.src,
      baseDir,
      cache,
      warnings,
      { isBackground: false, label: "branding logo" },
    );
  }

  for (const slide of presentationData.presentation?.slides || []) {
    if (slide.background) {
      slide.background = await inlineAssetReference(
        slide.background,
        baseDir,
        cache,
        warnings,
        { isBackground: true, label: "slide background" },
      );
    }

    for (const element of slide.elements || []) {
      if (element.type === "image" && element.src) {
        element.src = await inlineAssetReference(
          element.src,
          baseDir,
          cache,
          warnings,
          { isBackground: false, label: "image" },
        );
      }
    }
  }
}

async function inlineAssetReference(
  rawValue,
  baseDir,
  cache,
  warnings,
  { isBackground, label },
) {
  if (typeof rawValue !== "string") {
    return rawValue;
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    return rawValue;
  }

  if (isBackground && isCssColorOrGradient(trimmed)) {
    return rawValue;
  }

  let candidatePath = trimmed;
  let wrappedInUrl = false;
  if (isBackground) {
    const urlMatch = trimmed.match(/^url\(\s*(['"]?)([^)'"]+)\1\s*\)$/i);
    if (urlMatch) {
      candidatePath = urlMatch[2].trim();
      wrappedInUrl = true;
    }
  }

  if (isRemoteOrDataUri(candidatePath)) {
    return rawValue;
  }

  const resolvedPath = resolveLocalAssetFile(candidatePath, baseDir);
  if (!resolvedPath || !isExistingFile(resolvedPath)) {
    const warning = `Missing local ${label} asset "${candidatePath}" (baseDir: ${baseDir})`;
    console.warn(`Warning: ${warning}`);
    warnings.push(warning);
    return rawValue;
  }

  const ext = extname(resolvedPath).toLowerCase();
  if (!ALLOWED_LOCAL_IMAGE_EXTENSIONS.has(ext)) {
    const warning = `Refusing to inline non-image local ${label} asset "${candidatePath}" (extension: "${ext || "none"}")`;
    console.warn(`Warning: ${warning}`);
    warnings.push(warning);
    return rawValue;
  }

  if (isPathOutsideDirectory(resolvedPath, baseDir)) {
    const warning = `Local ${label} asset "${candidatePath}" resolved outside presentation directory (${resolvedPath})`;
    console.warn(`Warning: ${warning}`);
    warnings.push(warning);
  }

  let dataUri = cache.get(resolvedPath);
  if (!dataUri) {
    const bytes = await readFile(resolvedPath);
    const mimeType = getImageContentType(resolvedPath);
    dataUri = `data:${mimeType};base64,${bytes.toString("base64")}`;
    cache.set(resolvedPath, dataUri);
  }

  return wrappedInUrl ? `url("${dataUri}")` : dataUri;
}

function isPathOutsideDirectory(targetPath, baseDir) {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel.startsWith("..") || isAbsolute(rel);
}

function getImageContentType(filePath) {
  switch (extname(filePath).toLowerCase()) {
    case ".bmp":
      return "image/bmp";
    case ".ico":
      return "image/x-icon";
    default:
      return getContentType(filePath);
  }
}

function isCssColorOrGradient(value) {
  if (value.startsWith("#")) {
    return true;
  }
  if (/^(repeating-)?(linear|radial|conic)-gradient\(/i.test(value)) {
    return true;
  }
  if (
    /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\(/i.test(value)
  ) {
    return true;
  }
  if (/^[a-z]+$/i.test(value)) {
    return true;
  }
  return false;
}

function isRemoteOrDataUri(value) {
  if (value.startsWith("//")) {
    return true;
  }
  if (/^(https?|data|blob):/i.test(value)) {
    return true;
  }
  if (/^[a-zA-Z]:[\\/]/.test(value)) {
    return false;
  }
  const protocolMatch = value.match(/^([a-zA-Z][a-zA-Z\d+.-]*):/);
  if (protocolMatch && protocolMatch[1].toLowerCase() !== "file") {
    return true;
  }
  return false;
}

function resolveLocalAssetFile(assetPath, baseDir) {
  if (assetPath.startsWith("file://")) {
    try {
      const filePath = resolve(fileURLToPath(assetPath));
      return isExistingFile(filePath) ? filePath : null;
    } catch {
      return null;
    }
  }

  if (assetPath.startsWith("/")) {
    if (isExistingFile(assetPath)) {
      return resolve(assetPath);
    }

    const trimmed = assetPath.replace(/^\/+/, "");
    const candidates = [
      resolve(PACKAGE_ROOT, trimmed),
      resolve(process.cwd(), trimmed),
      resolve(baseDir, trimmed),
      resolve(baseDir, "..", trimmed),
      resolve(baseDir, "..", "..", trimmed),
    ];

    for (const candidate of candidates) {
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  const resolved = resolvePresentationAssetPath(assetPath, baseDir);
  if (resolved && isExistingFile(resolved)) {
    return resolved;
  }

  return null;
}

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function applyMermaidDiagrams(root, document, parsedSlides, mermaidSvgs, warnings) {
  const expectedDiagrams = [];
  for (const slide of parsedSlides) {
    for (const element of slide.elements || []) {
      if (element.type === "mermaid") {
        expectedDiagrams.push(element.diagram || "");
      }
    }
  }

  const sections = Array.from(root.children).filter(
    (child) => child.tagName && child.tagName.toLowerCase() === "section",
  );
  const mermaidContainers = Array.from(root.querySelectorAll(".mermaid"));
  if (mermaidContainers.length === 0) {
    return;
  }

  let fallbackUsed = false;
  const perSlideCounts = new Map();

  mermaidContainers.forEach((container, index) => {
    const section = container.closest("section");
    const slideIndex = Math.max(0, sections.indexOf(section));
    const diagramIndex = perSlideCounts.get(slideIndex) ?? 0;
    perSlideCounts.set(slideIndex, diagramIndex + 1);

    const svgMarkup = getMermaidSvgAt(mermaidSvgs, index);
    if (typeof svgMarkup === "string" && svgMarkup.includes("<svg")) {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = svgMarkup;
      const svg = wrapper.querySelector("svg");
      if (svg) {
        sanitizeSvgElement(svg);
        namespaceSvgIds(svg, `mmd-s${slideIndex}-d${diagramIndex}-`);
        normalizeMermaidSvg(svg);
        container.innerHTML = "";
        container.appendChild(svg);
        return;
      }
    }

    const rawDiagram =
      expectedDiagrams[index] !== undefined
        ? expectedDiagrams[index]
        : (container.textContent || "").trim();
    const pre = document.createElement("pre");
    pre.className = "mermaid-fallback";
    const code = document.createElement("code");
    code.textContent = rawDiagram;
    pre.appendChild(code);
    container.replaceWith(pre);
    fallbackUsed = true;
  });

  if (fallbackUsed) {
    const warning =
      "One or more Mermaid diagrams could not be pre-rendered as SVG and were embedded as fallback code blocks.";
    console.warn(`Warning: ${warning}`);
    warnings.push(warning);
  }
}

function sanitizeSvgElement(svg) {
  svg
    .querySelectorAll("script, iframe, object, embed")
    .forEach((node) => node.remove());

  const elements = [svg, ...svg.querySelectorAll("*")];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const nameLower = attr.name.toLowerCase();
      if (nameLower.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        nameLower === "href" ||
        nameLower === "xlink:href" ||
        nameLower === "src" ||
        nameLower === "action" ||
        nameLower === "formaction"
      ) {
        if (isUnsafeUrlProtocol(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }

    const xlinkHref = el.getAttributeNS?.(SVG_XLINK_NAMESPACE, "href");
    if (xlinkHref && isUnsafeUrlProtocol(xlinkHref)) {
      el.removeAttributeNS(SVG_XLINK_NAMESPACE, "href");
    }
  }
}

function isUnsafeUrlProtocol(value) {
  let normalized = "";
  const text = String(value || "");
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x20) {
      normalized += text[i].toLowerCase();
    }
  }
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

function getMermaidSvgAt(mermaidSvgs, index) {
  if (!mermaidSvgs) {
    return null;
  }
  if (Array.isArray(mermaidSvgs)) {
    return mermaidSvgs[index] ?? null;
  }
  if (mermaidSvgs instanceof Map) {
    return mermaidSvgs.get(index) ?? null;
  }
  if (typeof mermaidSvgs === "object") {
    return mermaidSvgs[index] ?? null;
  }
  return null;
}

function normalizeMermaidSvg(svg) {
  const width = Number.parseFloat(svg.getAttribute("width"));
  const height = Number.parseFloat(svg.getAttribute("height"));

  if (
    !svg.getAttribute("viewBox") &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }

  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.maxWidth = "100%";
}

async function captureMermaidSvgs(options) {
  let executablePath;
  try {
    executablePath = resolveChromeExecutablePath(options.chromePath);
  } catch (error) {
    return {
      svgs: null,
      warning: `Chrome unavailable for Mermaid rendering (${error.message}); falling back to diagram source blocks.`,
    };
  }

  let browser = null;
  let runtime = null;

  try {
    browser = await puppeteer.launch({
      args: ["--disable-dev-shm-usage", "--hide-scrollbars"],
      executablePath,
      headless: true,
    });

    runtime = await startLocalPresentationServer({
      host: options.host || "127.0.0.1",
      port: options.port ?? 0,
      presentationPath: options.presentationPath,
    });

    const page = await browser.newPage();
    const dims = getAspectRatioDimensions(
      runtime.presentationData.presentation?.metadata?.aspectRatio,
    );
    await page.setViewport({
      deviceScaleFactor: 1,
      width: dims.width,
      height: dims.height,
    });

    const exportUrl = new URL(runtime.presentationUrl);
    exportUrl.searchParams.set("export", "pptx");

    await page.goto(exportUrl.toString(), { waitUntil: "load" });
    await page.waitForFunction(
      () => window.__presentationExport?.ready === true,
      { timeout: 30000 },
    );

    const waitMs = options.waitMs ?? 400;
    if (waitMs > 0) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, waitMs));
    }

    const svgs = await page.evaluate(() => {
      return Array.from(document.querySelectorAll(".slides .mermaid")).map(
        (container) => {
          const svg = container.querySelector("svg");
          return svg ? svg.outerHTML : null;
        },
      );
    });

    return { svgs, warning: null };
  } catch (error) {
    return {
      svgs: null,
      warning: `Mermaid capture failed (${error.message}); falling back to diagram source blocks.`,
    };
  } finally {
    try {
      await browser?.close();
    } catch {
      // ignore cleanup error
    }
    try {
      runtime?.server?.httpServer?.closeAllConnections?.();
      await runtime?.server?.close();
    } catch {
      // ignore cleanup error
    }
  }
}

function renderMathInDocument(root, document) {
  let renderedCount = 0;

  function shouldSkipElement(element) {
    if (!element || element.nodeType !== 1) {
      return false;
    }
    if (IGNORED_MATH_TAGS.has(element.tagName)) {
      return true;
    }
    if (
      element.classList.contains("mermaid") ||
      element.classList.contains("mermaid-fallback") ||
      element.classList.contains("katex") ||
      (element.tagName === "ASIDE" && element.classList.contains("notes"))
    ) {
      return true;
    }
    return false;
  }

  function walk(node) {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === 1) {
        if (!shouldSkipElement(child)) {
          walk(child);
        }
      } else if (child.nodeType === 3) {
        const text = child.nodeValue || "";
        if (!mayContainMath(text)) {
          continue;
        }

        const segments = splitMathSegments(text);
        if (!segments.some((segment) => segment.type === "math")) {
          continue;
        }

        const fragment = document.createDocumentFragment();
        for (const segment of segments) {
          if (segment.type === "text") {
            if (segment.data) {
              fragment.appendChild(document.createTextNode(segment.data));
            }
            continue;
          }

          const renderedHtml = katex.renderToString(segment.data, {
            displayMode: segment.display,
            throwOnError: false,
            strict: "ignore",
          });
          const wrapper = document.createElement("span");
          wrapper.innerHTML = renderedHtml;
          while (wrapper.firstChild) {
            fragment.appendChild(wrapper.firstChild);
          }
          renderedCount += 1;
        }

        child.replaceWith(fragment);
      }
    }
  }

  walk(root);
  return renderedCount > 0;
}

function mayContainMath(text) {
  return text.includes("$") || text.includes("\\(") || text.includes("\\[");
}

function isEscapedAt(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findNextMathDelimiter(text, fromIndex) {
  let best = null;

  for (const delim of MATH_DELIMITERS) {
    let searchFrom = fromIndex;
    while (searchFrom < text.length) {
      const idx = text.indexOf(delim.left, searchFrom);
      if (idx === -1) {
        break;
      }

      if (
        (delim.left === "$" || delim.left === "$$") &&
        isEscapedAt(text, idx)
      ) {
        searchFrom = idx + 1;
        continue;
      }

      if (
        delim.left === "$" &&
        (text[idx + 1] === "$" || (idx > 0 && text[idx - 1] === "$"))
      ) {
        searchFrom = idx + 1;
        continue;
      }

      if (delim.left === "$" && /\s/.test(text[idx + 1] || "")) {
        searchFrom = idx + 1;
        continue;
      }

      if (
        !best ||
        idx < best.index ||
        (idx === best.index && delim.left.length > best.delim.left.length)
      ) {
        best = { index: idx, delim };
      }
      break;
    }
  }

  return best;
}

function findEndOfMath(rightDelimiter, text, startIndex) {
  let index = startIndex;
  let braceLevel = 0;
  const delimLength = rightDelimiter.length;

  while (index < text.length) {
    const ch = text[index];

    if (
      braceLevel <= 0 &&
      text.slice(index, index + delimLength) === rightDelimiter
    ) {
      if (rightDelimiter === "$" && isEscapedAt(text, index)) {
        index += 1;
        continue;
      }
      if (
        rightDelimiter === "$" &&
        index > startIndex &&
        /\s/.test(text[index - 1])
      ) {
        index += 1;
        continue;
      }
      return index;
    }

    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "{") {
      braceLevel += 1;
    } else if (ch === "}") {
      braceLevel -= 1;
    }

    index += 1;
  }

  return -1;
}

function splitMathSegments(text) {
  const segments = [];
  let cursor = 0;

  while (cursor < text.length) {
    const next = findNextMathDelimiter(text, cursor);
    if (!next) {
      segments.push({ type: "text", data: text.slice(cursor) });
      break;
    }

    if (next.index > cursor) {
      segments.push({ type: "text", data: text.slice(cursor, next.index) });
    }

    const contentStart = next.index + next.delim.left.length;
    const endIndex = findEndOfMath(next.delim.right, text, contentStart);

    if (endIndex === -1) {
      segments.push({ type: "text", data: next.delim.left });
      cursor = contentStart;
      continue;
    }

    const mathContent = text.slice(contentStart, endIndex);
    if (!mathContent.trim()) {
      segments.push({
        type: "text",
        data: text.slice(next.index, endIndex + next.delim.right.length),
      });
    } else {
      segments.push({
        type: "math",
        data: mathContent,
        display: next.delim.display,
      });
    }

    cursor = endIndex + next.delim.right.length;
  }

  return segments;
}

function getPrismRuntime() {
  if (!cachedPrismRuntime) {
    const Prism = nodeRequire("prismjs");
    const loadLanguages = nodeRequire("prismjs/components/index.js");
    loadLanguages(DEFAULT_PRISM_LANGUAGES);
    cachedPrismRuntime = { Prism, loadLanguages };
  }
  return cachedPrismRuntime;
}

function highlightCodeInDocument(root) {
  const codeBlocks = Array.from(
    root.querySelectorAll(
      'code[class^="language-"], code[class*=" language-"]',
    ),
  );

  if (codeBlocks.length === 0) {
    return false;
  }

  const { Prism, loadLanguages } = getPrismRuntime();
  let highlightedAny = false;

  for (const codeEl of codeBlocks) {
    const match = codeEl.className.match(/\blanguage-([a-zA-Z0-9_+-]+)\b/);
    if (!match) {
      continue;
    }

    const lang = match[1].toLowerCase();
    if (lang === "none" || lang === "plaintext" || lang === "text") {
      continue;
    }

    if (
      codeEl.parentElement &&
      codeEl.parentElement.tagName === "PRE" &&
      !codeEl.parentElement.classList.contains(`language-${lang}`)
    ) {
      codeEl.parentElement.classList.add(`language-${lang}`);
    }

    if (!Prism.languages[lang]) {
      try {
        loadLanguages([lang]);
      } catch {
        // Unsupported grammar; leave raw escaped text intact
      }
    }

    const grammar = Prism.languages[lang];
    if (grammar) {
      const source = codeEl.textContent || "";
      codeEl.innerHTML = Prism.highlight(source, grammar, lang);
      highlightedAny = true;
    }
  }

  return highlightedAny || codeBlocks.length > 0;
}

async function loadStylesCss() {
  if (!cachedStylesCss) {
    cachedStylesCss = await readFile(STYLES_CSS_PATH, "utf-8");
  }
  return cachedStylesCss;
}

async function loadPrismCss() {
  if (!cachedPrismCss) {
    cachedPrismCss = await readFile(PRISM_THEME_CSS_PATH, "utf-8");
  }
  return cachedPrismCss;
}

async function loadInlinedKatexCss() {
  if (cachedKatexCss) {
    return cachedKatexCss;
  }

  const rawCss = await readFile(KATEX_CSS_PATH, "utf-8");
  const fontCache = new Map();

  const fontFaceMatches = Array.from(rawCss.matchAll(/@font-face\s*\{[^}]*\}/g));
  let result = "";
  let lastIndex = 0;

  for (const match of fontFaceMatches) {
    const start = match.index;
    const block = match[0];
    result += rawCss.slice(lastIndex, start);

    const woff2Match = block.match(
      /url\(\s*['"]?([^)'"]+\.woff2)['"]?\s*\)\s*format\([^)]+\)/i,
    );

    if (woff2Match) {
      const relativeFontPath = woff2Match[1];
      let dataUri = fontCache.get(relativeFontPath);
      if (!dataUri) {
        const fontFilePath = resolve(KATEX_DIST_DIR, relativeFontPath);
        const fontBytes = await readFile(fontFilePath);
        dataUri = `data:font/woff2;base64,${fontBytes.toString("base64")}`;
        fontCache.set(relativeFontPath, dataUri);
      }

      const rewrittenBlock = block.replace(
        /src\s*:[^;}]+/i,
        `src:url("${dataUri}") format("woff2")`,
      );
      result += rewrittenBlock;
    } else {
      result += block;
    }

    lastIndex = start + block.length;
  }

  result += rawCss.slice(lastIndex);
  cachedKatexCss = result;
  return cachedKatexCss;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeStyleContent(css) {
  return String(css || "").replace(/<\/(style)/gi, "<\\/$1");
}

function serializeJsonForScriptTag(value) {
  return JSON.stringify(value)
    .replace(/<\/(script)/gi, "<\\/$1")
    .replace(/<!--/g, "\\u003c!--")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildRevealTypographyCss() {
  return `
/* Standalone Reveal typography parity (matching reveal.js/dist/theme/white.css) */
:root {
  --r-main-font-size: 42px;
  --r-block-margin: 20px;
  --r-heading-margin: 0 0 20px 0;
  --r-heading-line-height: 1.2;
  --r-heading-letter-spacing: normal;
  --r-heading-font-weight: 600;
  --r-heading1-size: 2.5em;
  --r-heading2-size: 1.6em;
  --r-heading3-size: 1.3em;
  --r-heading4-size: 1em;
}

.reveal {
  font-size: var(--r-main-font-size, 42px);
  font-weight: normal;
  color: var(--theme-text, #1e293b);
}

.reveal .slides section,
.reveal .slides section > section {
  line-height: 1.3;
  font-weight: inherit;
}

.reveal h1,
.reveal h2,
.reveal h3,
.reveal h4,
.reveal h5,
.reveal h6 {
  margin: var(--r-heading-margin, 0 0 20px 0);
  line-height: var(--r-heading-line-height, 1.2);
  letter-spacing: var(--r-heading-letter-spacing, normal);
  word-wrap: break-word;
}

.reveal h1 {
  font-size: var(--r-heading1-size, 2.5em);
}

.reveal h2 {
  font-size: var(--r-heading2-size, 1.6em);
}

.reveal h3 {
  font-size: var(--r-heading3-size, 1.3em);
}

.reveal h4 {
  font-size: var(--r-heading4-size, 1em);
}

.reveal h1:last-child,
.reveal h2:last-child,
.reveal h3:last-child,
.reveal h4:last-child,
.reveal h5:last-child,
.reveal h6:last-child {
  margin-bottom: 0;
}

.reveal p {
  margin: var(--r-block-margin, 20px) 0;
  line-height: 1.3;
}

.reveal pre {
  display: block;
  position: relative;
  text-align: left;
  font-size: 0.55em;
  line-height: 1.2em;
  word-wrap: break-word;
}

.reveal code {
  text-transform: none;
  tab-size: 2;
}

.reveal sup {
  vertical-align: super;
  font-size: smaller;
}

.reveal sub {
  vertical-align: sub;
  font-size: smaller;
}
`;
}

function buildStandaloneViewerCss(dimensions) {
  return `
/* Standalone stage & viewport scaling */
.apb-standalone-reveal {
  position: relative;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background: var(--theme-background, #ffffff);
}

.apb-stage-backdrop {
  position: absolute;
  inset: 0;
  z-index: 0;
  background-color: var(--theme-background, #ffffff);
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  transition: background-color 0.2s ease;
}

.apb-standalone-reveal > .slides {
  position: absolute;
  top: 50%;
  left: 50%;
  z-index: 1;
  width: ${dimensions.width}px;
  height: ${dimensions.height}px;
  transform: translate(-50%, -50%) scale(var(--apb-scale, 1));
  transform-origin: center center;
  overflow: hidden;
}

.apb-standalone-reveal > .slides > section {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: none;
  box-sizing: border-box;
  overflow: hidden;
}

.apb-standalone-reveal > .slides > section.present {
  display: block;
}

.reveal aside.notes,
.reveal .speaker-notes {
  display: none !important;
}

/* Fragment progressive reveal */
.reveal .fragment {
  transition: opacity 0.25s ease, transform 0.25s ease, visibility 0.25s ease;
}

.reveal .fragment:not(.visible) {
  opacity: 0;
  visibility: hidden;
}

.reveal .fragment.fade-up:not(.visible) {
  transform: translateY(20px);
}

.reveal .fragment.fade-down:not(.visible) {
  transform: translateY(-20px);
}

.reveal .fragment.zoom-in:not(.visible) {
  transform: scale(0.92);
}

.reveal .fragment.visible {
  opacity: 1;
  visibility: visible;
  transform: none;
}

/* Image & Mermaid fallback polish */
.apb-standalone-reveal .image-element {
  flex: 0 1 auto;
  min-height: 0;
  max-height: 100%;
}

.apb-standalone-reveal .image-frame {
  max-height: var(--image-frame-max-height, 68vh);
}

.apb-standalone-reveal .image-element img {
  margin: 0;
  max-width: 100%;
  max-height: var(--image-frame-max-height, 68vh);
  object-fit: contain;
}

.mermaid-fallback {
  width: 100%;
  margin: 0;
  padding: 1rem 1.25rem;
  border-radius: var(--border-radius, 8px);
  background: #0f172a;
  color: #e2e8f0;
  font-family: var(--font-code, "SF Mono", Monaco, monospace);
  font-size: 0.72em;
  line-height: 1.45;
  overflow: auto;
  white-space: pre-wrap;
}

/* Standalone controls, slide number, progress bar & blackout */
.apb-controls {
  position: fixed;
  right: 20px;
  bottom: 22px;
  z-index: 40;
  display: flex;
  align-items: center;
  gap: 8px;
}

.apb-nav-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid rgba(15, 23, 42, 0.16);
  background: rgba(255, 255, 255, 0.88);
  color: #0f172a;
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
  backdrop-filter: blur(6px);
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.12);
  transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

.apb-nav-btn:hover:not(:disabled) {
  background: var(--theme-primary, #2563eb);
  border-color: var(--theme-primary, #2563eb);
  color: #ffffff;
}

.apb-nav-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.apb-overview-btn {
  font-size: 16px;
}

.apb-slide-number {
  position: fixed;
  left: 20px;
  bottom: 22px;
  z-index: 40;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #f8fafc;
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  pointer-events: none;
}

.apb-slide-number[hidden] {
  display: none;
}

.apb-progress {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 45;
  height: 4px;
  background: rgba(15, 23, 42, 0.14);
  pointer-events: none;
}

.apb-progress[hidden] {
  display: none;
}

.apb-progress-bar {
  height: 100%;
  width: 0%;
  background: var(--theme-primary, #2563eb);
  transition: width 0.2s ease;
}

.apb-blackout {
  position: fixed;
  inset: 0;
  z-index: 150;
  background: #000000;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.18s ease, visibility 0s linear 0.18s;
}

.apb-blackout.visible {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transition: opacity 0.18s ease, visibility 0s;
}

body[data-overview-open="true"] .apb-controls,
body[data-overview-open="true"] .apb-slide-number {
  visibility: hidden;
  pointer-events: none;
}

@media print {
  .apb-controls,
  .apb-slide-number,
  .apb-progress,
  .apb-blackout {
    display: none !important;
  }
}
`;
}

function buildStandaloneRuntimeScript() {
  return `(function () {
  "use strict";

  var revealEl = document.getElementById("apb-reveal");
  var slidesEl = document.getElementById("apb-slides");
  var backdropEl = document.getElementById("apb-stage-backdrop");
  var prevBtn = document.getElementById("apb-prev-btn");
  var nextBtn = document.getElementById("apb-next-btn");
  var overviewBtn = document.getElementById("apb-overview-btn");
  var slideNumberEl = document.getElementById("apb-slide-number");
  var progressEl = document.getElementById("apb-progress");
  var progressBarEl = document.getElementById("apb-progress-bar");
  var blackoutEl = document.getElementById("apb-blackout");
  var deckDataEl = document.getElementById("apb-deck-data");

  if (!revealEl || !slidesEl) {
    return;
  }

  var slideWidth = Number(revealEl.getAttribute("data-slide-width")) || 1920;
  var slideHeight = Number(revealEl.getAttribute("data-slide-height")) || 1080;
  var showProgress = revealEl.getAttribute("data-show-progress") !== "false";
  var showSlideNumbers = revealEl.getAttribute("data-show-slide-numbers") === "true";

  var deckData = null;
  try {
    deckData = deckDataEl ? JSON.parse(deckDataEl.textContent || "{}") : null;
  } catch (e) {
    deckData = null;
  }
  var slidesData = (deckData && deckData.presentation && Array.isArray(deckData.presentation.slides))
    ? deckData.presentation.slides
    : [];

  var sections = Array.prototype.filter.call(slidesEl.children, function (el) {
    return el.tagName && el.tagName.toLowerCase() === "section";
  });

  if (sections.length === 0) {
    return;
  }

  var currentIndex = 0;
  var currentFragmentStep = -1;
  var blackoutOpen = false;
  var overviewOpen = false;
  var isUpdatingHash = false;
  var overviewOverlay = null;
  var overviewGrid = null;
  var overviewCountBadge = null;
  var overviewCloseBtn = null;
  var overviewResizeObserver = null;
  var overviewScaleRaf = null;
  var previouslyFocused = null;

  var SVG_URL_ATTRS = [
    "marker-start",
    "marker-mid",
    "marker-end",
    "clip-path",
    "filter",
    "fill",
    "stroke",
    "mask",
    "style"
  ];
  var XLINK_NS = "http://www.w3.org/1999/xlink";
  var NON_EDITABLE_INPUTS = {
    button: true,
    checkbox: true,
    file: true,
    hidden: true,
    image: true,
    radio: true,
    range: true,
    reset: true,
    submit: true
  };

  function isEditableTarget(target) {
    if (!target || typeof target !== "object") {
      return false;
    }
    var el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) {
      return false;
    }
    if (el.isContentEditable) {
      return true;
    }
    var control = el.closest ? el.closest("input, textarea, select") : null;
    if (control) {
      if (control.tagName && control.tagName.toLowerCase() === "input") {
        var type = (control.getAttribute("type") || "text").toLowerCase();
        return !NON_EDITABLE_INPUTS[type];
      }
      return true;
    }
    var editableAncestor = el.closest ? el.closest("[contenteditable]") : null;
    if (editableAncestor) {
      return editableAncestor.getAttribute("contenteditable") !== "false";
    }
    return false;
  }

  function resolveSlideBackgroundStyle(backgroundValue) {
    var fallback = "var(--theme-background, #ffffff)";
    var trimmed = typeof backgroundValue === "string" ? backgroundValue.trim() : "";
    if (!trimmed) {
      return {
        backgroundColor: fallback,
        backgroundImage: "",
        backgroundSize: "",
        backgroundPosition: "",
        backgroundRepeat: ""
      };
    }
    if (/^(repeating-)?(linear|radial|conic)-gradient\\(/i.test(trimmed)) {
      return {
        backgroundColor: fallback,
        backgroundImage: trimmed,
        backgroundSize: "cover",
        backgroundPosition: "center",
        backgroundRepeat: "no-repeat"
      };
    }
    var isHex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed);
    var isFn = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\\(/i.test(trimmed);
    var isNamed = /^[a-z]+$/i.test(trimmed);
    if (isHex || isFn || isNamed) {
      return {
        backgroundColor: trimmed,
        backgroundImage: "",
        backgroundSize: "",
        backgroundPosition: "",
        backgroundRepeat: ""
      };
    }
    var bgImage = /^url\\(/i.test(trimmed)
      ? trimmed
      : 'url("' + trimmed.replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"') + '")';
    return {
      backgroundColor: fallback,
      backgroundImage: bgImage,
      backgroundSize: "cover",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat"
    };
  }

  function applyBackgroundToElement(targetEl, backgroundValue) {
    if (!targetEl) {
      return;
    }
    var bg = resolveSlideBackgroundStyle(backgroundValue);
    targetEl.style.backgroundColor = bg.backgroundColor;
    targetEl.style.backgroundImage = bg.backgroundImage;
    targetEl.style.backgroundSize = bg.backgroundSize;
    targetEl.style.backgroundPosition = bg.backgroundPosition;
    targetEl.style.backgroundRepeat = bg.backgroundRepeat;
  }

  function updateStageScale() {
    var margin = 0.04;
    var availW = Math.max(100, window.innerWidth * (1 - margin));
    var availH = Math.max(100, window.innerHeight * (1 - margin));
    var scale = Math.min(availW / slideWidth, availH / slideHeight);
    slidesEl.style.setProperty("--apb-scale", String(Math.max(0.1, scale)));
  }

  function getFragmentSteps(section) {
    var nodes = Array.prototype.slice.call(section.querySelectorAll(".fragment"));
    if (nodes.length === 0) {
      return [];
    }
    var indexedMap = new Map();
    var unindexed = [];
    nodes.forEach(function (node) {
      var raw = node.getAttribute("data-fragment-index");
      var parsed = raw !== null && raw !== "" ? Number.parseInt(raw, 10) : NaN;
      if (Number.isInteger(parsed) && parsed >= 0) {
        if (!indexedMap.has(parsed)) {
          indexedMap.set(parsed, []);
        }
        indexedMap.get(parsed).push(node);
      } else {
        unindexed.push([node]);
      }
    });
    var sortedKeys = Array.from(indexedMap.keys()).sort(function (a, b) {
      return a - b;
    });
    var steps = sortedKeys.map(function (key) {
      return indexedMap.get(key);
    });
    return steps.concat(unindexed);
  }

  function applyFragmentStep(section, stepIndex) {
    var steps = getFragmentSteps(section);
    steps.forEach(function (group, idx) {
      var visible = idx <= stepIndex;
      group.forEach(function (el) {
        el.classList.toggle("visible", visible);
      });
    });
    return steps.length;
  }

  function updateControlsAndIndicators() {
    var activeSection = sections[currentIndex];
    var steps = getFragmentSteps(activeSection);
    var atStart = currentIndex === 0 && currentFragmentStep < 0;
    var atEnd = currentIndex === sections.length - 1 && currentFragmentStep >= steps.length - 1;

    if (prevBtn) {
      prevBtn.disabled = atStart;
    }
    if (nextBtn) {
      nextBtn.disabled = atEnd;
    }

    if (slideNumberEl) {
      slideNumberEl.hidden = !showSlideNumbers;
      slideNumberEl.textContent = (currentIndex + 1) + " / " + sections.length;
    }

    if (progressEl && progressBarEl) {
      progressEl.hidden = !showProgress;
      var pct = sections.length <= 1
        ? 100
        : Math.round((currentIndex / (sections.length - 1)) * 100);
      progressBarEl.style.width = pct + "%";
      progressEl.setAttribute("aria-valuenow", String(pct));
    }
  }

  function syncHash(index) {
    var targetHash = "#/" + index;
    if (window.location.hash === targetHash) {
      return;
    }
    isUpdatingHash = true;
    try {
      window.location.hash = targetHash;
    } catch (e) {
      // ignore restricted hash updates
    }
    setTimeout(function () {
      isUpdatingHash = false;
    }, 0);
  }

  function parseSlideIndexFromHash() {
    var hash = (window.location.hash || "").trim();
    if (!hash || hash === "#") {
      return 0;
    }
    var numericMatch = hash.match(/^#\\/?([0-9]+)(?:\\/[0-9]+)?$/);
    if (numericMatch) {
      var idx = Number.parseInt(numericMatch[1], 10);
      return Math.max(0, Math.min(sections.length - 1, idx));
    }
    var idCandidate = hash.replace(/^#\\/?/, "");
    for (var i = 0; i < sections.length; i += 1) {
      if (sections[i].id && sections[i].id === idCandidate) {
        return i;
      }
    }
    return 0;
  }

  function showSlide(index, fragmentMode, updateHashFlag) {
    var clamped = Math.max(0, Math.min(sections.length - 1, index));
    currentIndex = clamped;

    sections.forEach(function (section, idx) {
      var active = idx === clamped;
      section.classList.toggle("present", active);
      section.classList.toggle("past", idx < clamped);
      section.classList.toggle("future", idx > clamped);
      section.setAttribute("aria-hidden", active ? "false" : "true");
    });

    var activeSection = sections[clamped];
    var steps = getFragmentSteps(activeSection);
    if (fragmentMode === "all") {
      currentFragmentStep = steps.length - 1;
    } else if (typeof fragmentMode === "number") {
      currentFragmentStep = Math.max(-1, Math.min(steps.length - 1, fragmentMode));
    } else {
      currentFragmentStep = -1;
    }
    applyFragmentStep(activeSection, currentFragmentStep);
    applyBackgroundToElement(
      backdropEl,
      activeSection.getAttribute("data-background-image") ||
        activeSection.getAttribute("data-background"),
    );
    updateControlsAndIndicators();

    if (updateHashFlag !== false) {
      syncHash(clamped);
    }
  }

  function next() {
    var activeSection = sections[currentIndex];
    var steps = getFragmentSteps(activeSection);
    if (currentFragmentStep < steps.length - 1) {
      currentFragmentStep += 1;
      applyFragmentStep(activeSection, currentFragmentStep);
      updateControlsAndIndicators();
      return;
    }
    if (currentIndex < sections.length - 1) {
      showSlide(currentIndex + 1, "none", true);
    }
  }

  function prev() {
    var activeSection = sections[currentIndex];
    if (currentFragmentStep >= 0) {
      currentFragmentStep -= 1;
      applyFragmentStep(activeSection, currentFragmentStep);
      updateControlsAndIndicators();
      return;
    }
    if (currentIndex > 0) {
      showSlide(currentIndex - 1, "all", true);
    }
  }

  function setBlackout(active) {
    blackoutOpen = Boolean(active);
    if (blackoutEl) {
      blackoutEl.classList.toggle("visible", blackoutOpen);
      blackoutEl.setAttribute("aria-hidden", blackoutOpen ? "false" : "true");
    }
  }

  function toggleFullscreen() {
    try {
      var result;
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          result = document.documentElement.requestFullscreen();
        }
      } else if (document.exitFullscreen) {
        result = document.exitFullscreen();
      }
      if (result && typeof result.catch === "function") {
        result.catch(function () {});
      }
    } catch (e) {
      // Fullscreen may be blocked outside user gesture
    }
  }

  function normalizeTitleText(value) {
    return typeof value === "string" ? value.replace(/\\s+/g, " ").trim() : "";
  }

  function deriveSlideTitle(section, index) {
    var attrTitle = normalizeTitleText(section.getAttribute("data-slide-title") || "");
    if (attrTitle) {
      return attrTitle;
    }
    var slideData = slidesData[index];
    if (slideData && normalizeTitleText(slideData.title)) {
      return normalizeTitleText(slideData.title);
    }
    var heading = section.querySelector("h1, h2, h3, h4, h5, h6");
    var headingText = normalizeTitleText(heading ? heading.textContent : "");
    if (headingText) {
      return headingText;
    }
    var textEl = section.querySelector(".text-element");
    var textVal = normalizeTitleText(textEl ? textEl.textContent : "");
    if (textVal) {
      return textVal;
    }
    return "Slide " + (index + 1);
  }

  function namespaceSvgIds(root, prefix) {
    var svgs = Array.prototype.slice.call(root.querySelectorAll("svg"));
    if (svgs.length === 0) {
      return;
    }
    var nodes = [];
    svgs.forEach(function (svg) {
      nodes.push(svg);
      Array.prototype.forEach.call(svg.querySelectorAll("*"), function (child) {
        nodes.push(child);
      });
    });

    var idMap = new Map();
    nodes.forEach(function (node) {
      var id = node.getAttribute("id");
      if (id && id.indexOf(prefix) !== 0) {
        var mapped = prefix + id;
        idMap.set(id, mapped);
        node.setAttribute("id", mapped);
      }
    });

    if (idMap.size === 0) {
      return;
    }

    function replaceUrlRefs(val) {
      return val.replace(/url\\(\\s*(['"]?)#([^)'"\\s]+)\\1\\s*\\)/g, function (m, q, id) {
        var next = idMap.get(id);
        return next ? "url(" + q + "#" + next + q + ")" : m;
      });
    }

    nodes.forEach(function (node) {
      SVG_URL_ATTRS.forEach(function (attr) {
        var val = node.getAttribute(attr);
        if (val && val.indexOf("#") !== -1) {
          var nextVal = replaceUrlRefs(val);
          if (nextVal !== val) {
            node.setAttribute(attr, nextVal);
          }
        }
      });
      var href = node.getAttribute("href");
      if (href && href.charAt(0) === "#") {
        var mappedHref = idMap.get(href.slice(1));
        if (mappedHref) {
          node.setAttribute("href", "#" + mappedHref);
        }
      }
      var xlinkHref = node.getAttributeNS ? node.getAttributeNS(XLINK_NS, "href") : null;
      if (xlinkHref && xlinkHref.charAt(0) === "#") {
        var mappedXlink = idMap.get(xlinkHref.slice(1));
        if (mappedXlink) {
          node.setAttributeNS(XLINK_NS, "xlink:href", "#" + mappedXlink);
        }
      }
      if (node.tagName && node.tagName.toLowerCase() === "style" && node.textContent) {
        var css = replaceUrlRefs(node.textContent);
        var sortedOldIds = Array.from(idMap.keys()).sort(function (a, b) {
          return b.length - a.length;
        });
        var idPattern = new RegExp(
          "#(" +
            sortedOldIds
              .map(function (oldId) {
                return oldId.replace(/[.*+?^$()|[\\]\\\\{}]/g, "\\\\$&");
              })
              .join("|") +
            ")(?![A-Za-z0-9_-])",
          "g"
        );
        var outCss = "";
        var depth = 0;
        var selBuf = "";
        for (var ci = 0; ci < css.length; ci += 1) {
          var ch = css.charAt(ci);
          if (ch === "{") {
            outCss += selBuf.replace(idPattern, function (m, id) {
              return "#" + idMap.get(id);
            }) + "{";
            selBuf = "";
            depth += 1;
          } else if (ch === "}") {
            if (depth > 0) {
              depth -= 1;
            }
            outCss += "}";
          } else if (depth === 0) {
            selBuf += ch;
          } else {
            outCss += ch;
          }
        }
        if (selBuf) {
          outCss += selBuf.replace(idPattern, function (m, id) {
            return "#" + idMap.get(id);
          });
        }
        if (outCss !== node.textContent) {
          node.textContent = outCss;
        }
      }
    });
  }

  function ensureOverviewOverlay() {
    if (overviewOverlay) {
      return;
    }
    overviewOverlay = document.createElement("div");
    overviewOverlay.id = "slide-overview-overlay";
    overviewOverlay.setAttribute("role", "dialog");
    overviewOverlay.setAttribute("aria-modal", "true");
    overviewOverlay.setAttribute("aria-label", "Slide overview");
    overviewOverlay.setAttribute("aria-hidden", "true");

    var header = document.createElement("div");
    header.className = "overview-header";

    var headerTitle = document.createElement("div");
    headerTitle.className = "overview-header-title";
    var h2 = document.createElement("h2");
    h2.textContent = "Slide Overview";
    overviewCountBadge = document.createElement("span");
    overviewCountBadge.className = "overview-slide-count";
    overviewCountBadge.setAttribute("data-overview-count", "");
    headerTitle.appendChild(h2);
    headerTitle.appendChild(overviewCountBadge);

    var headerActions = document.createElement("div");
    headerActions.className = "overview-header-actions";
    var hint = document.createElement("span");
    hint.className = "overview-shortcut-hint";
    hint.textContent = "Arrows to navigate · Enter to jump · Esc to close";
    overviewCloseBtn = document.createElement("button");
    overviewCloseBtn.type = "button";
    overviewCloseBtn.className = "overview-close-btn";
    overviewCloseBtn.setAttribute("aria-label", "Close slide overview");
    overviewCloseBtn.textContent = "\\u00d7";
    overviewCloseBtn.addEventListener("click", function (event) {
      event.stopPropagation();
      closeOverview(true);
    });
    headerActions.appendChild(hint);
    headerActions.appendChild(overviewCloseBtn);

    header.appendChild(headerTitle);
    header.appendChild(headerActions);

    overviewGrid = document.createElement("div");
    overviewGrid.className = "overview-grid";
    overviewGrid.setAttribute("data-overview-grid", "");

    overviewOverlay.appendChild(header);
    overviewOverlay.appendChild(overviewGrid);

    overviewOverlay.addEventListener("click", function (event) {
      if (event.target === overviewOverlay || event.target === overviewGrid) {
        closeOverview(true);
      }
    });

    document.body.appendChild(overviewOverlay);
  }

  function updateOverviewThumbnailScales() {
    if (!overviewGrid) {
      return;
    }
    var viewports = overviewGrid.querySelectorAll(".overview-thumb-viewport");
    var firstScale = 0;
    Array.prototype.forEach.call(viewports, function (vp) {
      var width = vp.clientWidth || vp.getBoundingClientRect().width;
      if (width > 0 && slideWidth > 0) {
        var scale = width / slideWidth;
        vp.style.setProperty("--overview-thumb-scale", String(scale));
        if (firstScale === 0) {
          firstScale = scale;
        }
      }
    });
    if (firstScale > 0) {
      overviewGrid.style.setProperty("--overview-thumb-scale", String(firstScale));
    }
  }

  function scheduleOverviewScaleUpdate() {
    if (overviewScaleRaf !== null) {
      cancelAnimationFrame(overviewScaleRaf);
    }
    overviewScaleRaf = requestAnimationFrame(function () {
      overviewScaleRaf = null;
      if (overviewOpen) {
        updateOverviewThumbnailScales();
      }
    });
  }

  function getOverviewCards() {
    if (!overviewGrid) {
      return [];
    }
    return Array.prototype.slice.call(overviewGrid.querySelectorAll(".overview-card"));
  }

  function computeGridColumnCount(cards) {
    if (cards.length <= 1) {
      return 1;
    }
    var firstTop = Math.round(cards[0].getBoundingClientRect().top);
    var cols = 0;
    for (var i = 0; i < cards.length; i += 1) {
      if (Math.abs(Math.round(cards[i].getBoundingClientRect().top) - firstTop) <= 4) {
        cols += 1;
      } else {
        break;
      }
    }
    return Math.max(1, cols);
  }

  function buildOverviewCards() {
    ensureOverviewOverlay();
    overviewGrid.innerHTML = "";
    overviewCountBadge.textContent = sections.length + " slide" + (sections.length === 1 ? "" : "s");

    var frag = document.createDocumentFragment();
    var cards = [];

    sections.forEach(function (section, index) {
      var title = deriveSlideTitle(section, index);
      var card = document.createElement("div");
      card.className = "overview-card";
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("data-slide-index", String(index));
      card.setAttribute("aria-label", "Slide " + (index + 1) + ": " + title);

      if (index === currentIndex) {
        card.classList.add("is-current");
        card.setAttribute("aria-current", "true");
      }

      var viewport = document.createElement("div");
      viewport.className = "overview-thumb-viewport";
      viewport.style.aspectRatio = slideWidth + " / " + slideHeight;
      applyBackgroundToElement(
        viewport,
        section.getAttribute("data-background-image") ||
          section.getAttribute("data-background"),
      );

      var stage = document.createElement("div");
      stage.className = "overview-thumb-stage reveal";
      stage.setAttribute("aria-hidden", "true");
      stage.style.width = slideWidth + "px";
      stage.style.height = slideHeight + "px";

      var slidesWrap = document.createElement("div");
      slidesWrap.className = "slides";

      var clone = section.cloneNode(true);
      if (clone.id) {
        clone.setAttribute("data-overview-source-id", clone.id);
        clone.removeAttribute("id");
      }
      clone.removeAttribute("aria-hidden");
      clone.classList.remove("past", "future", "present");
      clone.style.display = "block";
      clone.style.position = "relative";
      clone.style.width = "100%";
      clone.style.height = "100%";
      Array.prototype.forEach.call(clone.querySelectorAll(".fragment"), function (f) {
        f.classList.add("visible");
        f.style.opacity = "1";
        f.style.visibility = "visible";
        f.style.transform = "none";
      });
      namespaceSvgIds(clone, "ov-" + index + "-");

      slidesWrap.appendChild(clone);
      stage.appendChild(slidesWrap);
      viewport.appendChild(stage);

      var meta = document.createElement("div");
      meta.className = "overview-card-meta";
      var num = document.createElement("span");
      num.className = "overview-card-number";
      num.textContent = String(index + 1);
      var titleSpan = document.createElement("span");
      titleSpan.className = "overview-card-title";
      titleSpan.textContent = title;
      titleSpan.title = title;
      meta.appendChild(num);
      meta.appendChild(titleSpan);

      card.appendChild(viewport);
      card.appendChild(meta);

      card.addEventListener("click", function (event) {
        event.stopPropagation();
        closeOverview(false);
        showSlide(index, "none", true);
      });

      frag.appendChild(card);
      cards.push(card);
    });

    overviewGrid.appendChild(frag);
    return cards;
  }

  function openOverview() {
    if (overviewOpen) {
      return;
    }
    previouslyFocused = document.activeElement;
    var cards = buildOverviewCards();
    overviewOpen = true;
    document.body.setAttribute("data-overview-open", "true");
    overviewOverlay.classList.add("visible");
    overviewOverlay.setAttribute("aria-hidden", "false");

    updateOverviewThumbnailScales();
    scheduleOverviewScaleUpdate();

    if (typeof ResizeObserver === "function") {
      overviewResizeObserver = new ResizeObserver(function () {
        if (overviewOpen) {
          updateOverviewThumbnailScales();
        }
      });
      overviewResizeObserver.observe(overviewGrid);
    }

    var currentCard = cards[currentIndex] || cards[0];
    if (currentCard) {
      currentCard.focus();
    }
  }

  function closeOverview(restoreFocus) {
    if (!overviewOpen) {
      return;
    }
    overviewOpen = false;
    if (overviewScaleRaf !== null) {
      cancelAnimationFrame(overviewScaleRaf);
      overviewScaleRaf = null;
    }
    if (overviewResizeObserver) {
      overviewResizeObserver.disconnect();
      overviewResizeObserver = null;
    }
    overviewOverlay.classList.remove("visible");
    overviewOverlay.setAttribute("aria-hidden", "true");
    overviewGrid.innerHTML = "";
    document.body.removeAttribute("data-overview-open");

    if (restoreFocus && previouslyFocused && typeof previouslyFocused.focus === "function" && document.contains(previouslyFocused)) {
      previouslyFocused.focus();
    }
    previouslyFocused = null;
  }

  function toggleOverview() {
    if (overviewOpen) {
      closeOverview(true);
    } else {
      openOverview();
    }
  }

  function handleOverviewKeydown(event) {
    var key = event.key;
    if (key === "Tab") {
      var focusables = [overviewCloseBtn].concat(getOverviewCards()).filter(Boolean);
      if (focusables.length > 0) {
        var idx = focusables.indexOf(document.activeElement);
        if (event.shiftKey) {
          if (idx <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (idx === focusables.length - 1 || idx === -1) {
          event.preventDefault();
          focusables[0].focus();
        }
      }
      return;
    }

    if (key === "Escape" || key.toLowerCase() === "o") {
      event.preventDefault();
      closeOverview(true);
      return;
    }

    var cards = getOverviewCards();
    if (key === "Enter" || key === " ") {
      event.preventDefault();
      if (document.activeElement === overviewCloseBtn) {
        closeOverview(true);
        return;
      }
      var activeCard = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest(".overview-card")
        : null;
      var activeIdx = activeCard ? cards.indexOf(activeCard) : -1;
      var targetIdx = activeIdx >= 0 ? activeIdx : currentIndex;
      closeOverview(false);
      showSlide(targetIdx, "none", true);
      return;
    }

    if (cards.length > 0) {
      var focusedCard = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest(".overview-card")
        : null;
      var baseIdx = focusedCard ? cards.indexOf(focusedCard) : currentIndex;
      if (baseIdx < 0) {
        baseIdx = currentIndex;
      }
      var nextIdx = null;
      if (key === "ArrowRight") {
        nextIdx = Math.min(cards.length - 1, baseIdx + 1);
      } else if (key === "ArrowLeft") {
        nextIdx = Math.max(0, baseIdx - 1);
      } else if (key === "ArrowDown") {
        nextIdx = Math.min(cards.length - 1, baseIdx + computeGridColumnCount(cards));
      } else if (key === "ArrowUp") {
        nextIdx = Math.max(0, baseIdx - computeGridColumnCount(cards));
      } else if (key === "Home") {
        nextIdx = 0;
      } else if (key === "End") {
        nextIdx = cards.length - 1;
      }

      if (nextIdx !== null && cards[nextIdx]) {
        event.preventDefault();
        cards[nextIdx].focus();
        cards[nextIdx].scrollIntoView({ block: "nearest" });
      }
    }
  }

  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    if (overviewOpen) {
      if (!isEditableTarget(event.target)) {
        handleOverviewKeydown(event);
      }
      return;
    }

    if (isEditableTarget(event.target)) {
      return;
    }

    var key = event.key;
    var lower = key.toLowerCase();

    if (blackoutOpen) {
      if (key === "Escape" || lower === "b" || key === ".") {
        event.preventDefault();
        setBlackout(false);
      }
      return;
    }

    if (key === "Escape" || lower === "o") {
      event.preventDefault();
      toggleOverview();
      return;
    }

    if (key === "ArrowRight" || key === " " || key === "PageDown" || key === "ArrowDown") {
      if (key === " " && event.target && event.target.closest && event.target.closest("button, a")) {
        return;
      }
      event.preventDefault();
      next();
      return;
    }

    if (key === "ArrowLeft" || key === "PageUp" || key === "ArrowUp") {
      event.preventDefault();
      prev();
      return;
    }

    if (key === "Home") {
      event.preventDefault();
      showSlide(0, "none", true);
      return;
    }

    if (key === "End") {
      event.preventDefault();
      showSlide(sections.length - 1, "none", true);
      return;
    }

    if (lower === "f") {
      event.preventDefault();
      toggleFullscreen();
      return;
    }

    if (lower === "b" || key === ".") {
      event.preventDefault();
      setBlackout(!blackoutOpen);
    }
  });

  if (prevBtn) {
    prevBtn.addEventListener("click", function () {
      prev();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", function () {
      next();
    });
  }
  if (overviewBtn) {
    overviewBtn.addEventListener("click", function () {
      toggleOverview();
    });
  }

  window.addEventListener("resize", function () {
    updateStageScale();
    if (overviewOpen) {
      scheduleOverviewScaleUpdate();
    }
  });

  window.addEventListener("hashchange", function () {
    if (isUpdatingHash) {
      return;
    }
    var target = parseSlideIndexFromHash();
    if (target !== currentIndex) {
      showSlide(target, "none", false);
    }
  });

  updateStageScale();
  var initialIndex = parseSlideIndexFromHash();
  showSlide(initialIndex, "none", Boolean(window.location.hash));

  window.__apbStandalone = {
    getCurrentIndex: function () { return currentIndex; },
    getSlideCount: function () { return sections.length; },
    goToSlide: function (idx) { showSlide(idx, "none", true); },
    next: next,
    prev: prev,
    openOverview: openOverview,
    closeOverview: function () { closeOverview(true); },
    isOverviewOpen: function () { return overviewOpen; }
  };
})();`;
}

function assembleStandaloneDocument({
  dimensions,
  katexCss,
  metadata,
  originalPresentationData,
  prismCss,
  slidesHtml,
  stylesCss,
  themeCSS,
}) {
  const title = escapeHtml(metadata.title || "Presentation");
  const controls = metadata.controls || {};
  const showProgress = controls.progress !== false;
  const showSlideNumbers = controls.slideNumbers === true;

  const revealTypographyCss = buildRevealTypographyCss();
  const standaloneViewerCss = buildStandaloneViewerCss(dimensions);
  const combinedCss = [
    revealTypographyCss,
    prismCss,
    katexCss,
    stylesCss,
    standaloneViewerCss,
    themeCSS,
  ]
    .filter(Boolean)
    .map(escapeStyleContent)
    .join("\n\n");

  const embeddedJson = serializeJsonForScriptTag(originalPresentationData);
  const runtimeScript = `\n${buildStandaloneRuntimeScript()}\n`;
  const runtimeHash = createHash("sha256")
    .update(runtimeScript, "utf-8")
    .digest("base64");
  const cspContent = `default-src 'none'; script-src 'sha256-${runtimeHash}'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data:;`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${cspContent}">
  <title>${title}</title>
  <style>
${combinedCss}
  </style>
</head>
<body>
  <div class="reveal apb-standalone-reveal" id="apb-reveal" data-slide-width="${dimensions.width}" data-slide-height="${dimensions.height}" data-show-progress="${showProgress ? "true" : "false"}" data-show-slide-numbers="${showSlideNumbers ? "true" : "false"}">
    <div class="apb-stage-backdrop" id="apb-stage-backdrop"></div>
    <div class="slides" id="apb-slides">
${slidesHtml}
    </div>
    <div class="apb-controls" aria-label="Slide navigation">
      <button type="button" class="apb-nav-btn apb-prev-btn" id="apb-prev-btn" aria-label="Previous slide">&#8249;</button>
      <button type="button" class="apb-nav-btn apb-next-btn" id="apb-next-btn" aria-label="Next slide">&#8250;</button>
      <button type="button" class="apb-nav-btn apb-overview-btn" id="apb-overview-btn" aria-label="Slide overview (Esc or O)" title="Slide overview (Esc / O)">&#8862;</button>
    </div>
    <div class="apb-slide-number" id="apb-slide-number" aria-live="polite"${showSlideNumbers ? "" : " hidden"}></div>
    <div class="apb-progress" id="apb-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"${showProgress ? "" : " hidden"}>
      <div class="apb-progress-bar" id="apb-progress-bar"></div>
    </div>
    <div class="apb-blackout" id="apb-blackout" aria-hidden="true"></div>
  </div>
  <script type="application/json" id="apb-deck-data">${embeddedJson}</script>
  <script>${runtimeScript}</script>
</body>
</html>
`;
}
