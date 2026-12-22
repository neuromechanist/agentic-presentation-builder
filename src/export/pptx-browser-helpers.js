import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import katex from "katex";
import puppeteer from "puppeteer-core";
import { resolveChromeExecutablePath } from "../utils/chrome.js";

const nodeRequire = createRequire(import.meta.url);
const KATEX_CSS_PATH = nodeRequire.resolve("katex/dist/katex.min.css");
const KATEX_DIST_DIR = dirname(KATEX_CSS_PATH);

let cachedInlinedKatexCss = null;

/**
 * Load KaTeX CSS with all .woff2 fonts embedded as base64 data URIs so
 * headless Chrome renders equations completely offline with zero network calls.
 */
async function loadInlinedKatexCss() {
  if (cachedInlinedKatexCss) {
    return cachedInlinedKatexCss;
  }

  const rawCss = await readFile(KATEX_CSS_PATH, "utf-8");
  const fontCache = new Map();
  const fontFaceMatches = Array.from(
    rawCss.matchAll(/@font-face\s*\{[^}]*\}/g),
  );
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

      result += block.replace(
        /src\s*:[^;}]+/i,
        `src:url("${dataUri}") format("woff2")`,
      );
    } else {
      result += block;
    }

    lastIndex = start + block.length;
  }

  result += rawCss.slice(lastIndex);
  cachedInlinedKatexCss = result;
  return cachedInlinedKatexCss;
}

/**
 * Create lazy headless-Chrome rasterizers for SVG assets and KaTeX display math.
 * Chrome is launched at most once, ONLY when svgRenderer or mathRenderer is first
 * called. Callers MUST call `close()` inside a `finally` block after `pptx.writeFile`.
 *
 * @param {object} [options]
 * @param {string|null} [options.chromePath]
 * @param {number} [options.deviceScaleFactor]
 */
export function createPptxBrowserRenderers({
  chromePath = null,
  deviceScaleFactor = 2,
} = {}) {
  let browser = null;
  let page = null;
  let initPromise = null;
  let unavailableReason = null;
  let tempDir = null;
  let closed = false;
  let counter = 0;

  async function ensurePage() {
    if (closed) {
      return { page: null, error: "Browser renderer has already been closed" };
    }
    if (unavailableReason) {
      return { page: null, error: unavailableReason };
    }
    if (page && browser?.connected !== false) {
      return { page, error: null };
    }

    if (!initPromise) {
      initPromise = (async () => {
        const executablePath = resolveChromeExecutablePath(chromePath);
        browser = await puppeteer.launch({
          args: ["--disable-dev-shm-usage", "--hide-scrollbars"],
          executablePath,
          headless: true,
        });
        page = await browser.newPage();
        await page.setViewport({
          width: 1400,
          height: 900,
          deviceScaleFactor,
        });
        return page;
      })().catch((error) => {
        unavailableReason =
          error?.message || "Headless Chrome is unavailable for PPTX rendering";
        return null;
      });
    }

    const readyPage = await initPromise;
    if (!readyPage) {
      return { page: null, error: unavailableReason };
    }
    return { page: readyPage, error: null };
  }

  async function ensureTempDir() {
    if (!tempDir) {
      tempDir = await mkdtemp(join(tmpdir(), "agentic-pptx-assets-"));
    }
    return tempDir;
  }

  async function svgRenderer({
    svgPath = null,
    svgContent = null,
    width = 480,
    height = 480,
  }) {
    const { page: activePage, error } = await ensurePage();
    if (!activePage) {
      return { path: null, error };
    }

    try {
      const svgText =
        typeof svgContent === "string"
          ? svgContent
          : await readFile(svgPath, "utf-8");
      const targetW = Math.max(32, Math.min(2000, Math.round(width)));
      const targetH = Math.max(32, Math.min(2000, Math.round(height)));
      const dims = extractSvgDimensions(svgText, targetW, targetH);

      const svgBase64 = Buffer.from(svgText, "utf-8").toString("base64");
      const dataUri = `data:image/svg+xml;base64,${svgBase64}`;

      await activePage.setViewport({
        width: Math.max(dims.width + 16, 200),
        height: Math.max(dims.height + 16, 200),
        deviceScaleFactor,
      });

      const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; background: transparent; }
      #svg-target { display: block; width: ${dims.width}px; height: ${dims.height}px; }
    </style>
  </head>
  <body>
    <img id="svg-target" src="${dataUri}" alt="" />
  </body>
</html>`;

      await activePage.setContent(html, { waitUntil: "load" });
      const loadStatus = await activePage.evaluate(async () => {
        const img = document.getElementById("svg-target");
        if (!img) return { loaded: false, naturalWidth: 0, naturalHeight: 0 };
        if (!img.complete) {
          await new Promise((resolveImg) => {
            img.addEventListener("load", resolveImg, { once: true });
            img.addEventListener("error", resolveImg, { once: true });
          });
        }
        return {
          loaded: img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        };
      });

      if (!loadStatus.loaded) {
        return {
          path: null,
          error: "SVG failed to decode (naturalWidth === 0)",
        };
      }

      const target = await activePage.$("#svg-target");
      if (!target) {
        return { path: null, error: "SVG render target element missing" };
      }

      const dir = await ensureTempDir();
      counter += 1;
      const outPath = join(dir, `svg-${counter}.png`);
      await target.screenshot({
        path: outPath,
        type: "png",
        omitBackground: true,
      });

      return { path: outPath, width: dims.width, height: dims.height };
    } catch (renderError) {
      return {
        path: null,
        error: renderError?.message || "Failed to rasterize SVG",
      };
    }
  }

  async function mathRenderer({
    latex,
    color = "1E293B",
    fontSize = 26,
    maxWidthPx = 1100,
  }) {
    const { page: activePage, error } = await ensurePage();
    if (!activePage) {
      return { path: null, error };
    }

    try {
      const katexCss = await loadInlinedKatexCss();
      const renderedHtml = katex.renderToString(latex, {
        displayMode: true,
        throwOnError: true,
        output: "html",
      });

      const safeColor = /^[0-9A-Fa-f]{6}$/.test(color) ? color : "1E293B";
      const safeFontSize = Math.max(14, Math.min(64, Math.round(fontSize)));
      const initialViewportWidth = Math.max(
        1400,
        Math.min(2400, Math.round(maxWidthPx) + 128),
      );
      const initialViewportHeight = 600;

      await activePage.setViewport({
        width: initialViewportWidth,
        height: initialViewportHeight,
        deviceScaleFactor,
      });

      const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>${katexCss}</style>
    <style>
      html, body {
        margin: 0;
        padding: 0;
        background: transparent;
      }
      #math-host {
        display: inline-block;
        width: max-content;
        padding: 8px 14px;
        color: #${safeColor};
        font-size: ${safeFontSize}px;
        background: transparent;
      }
      #math-host .katex-display {
        margin: 0;
      }
    </style>
  </head>
  <body>
    <div id="math-host">${renderedHtml}</div>
  </body>
</html>`;

      await activePage.setContent(html, { waitUntil: "load" });
      await activePage.evaluate(async () => {
        if (document.fonts?.ready) {
          await document.fonts.ready;
        }
      });

      const target =
        (await activePage.$("#math-host .katex-display")) ||
        (await activePage.$("#math-host"));
      if (!target) {
        return { path: null, error: "KaTeX display element not found" };
      }

      let box = await target.boundingBox();
      if (!box || box.width < 1 || box.height < 1) {
        return { path: null, error: "KaTeX equation rendered with empty box" };
      }

      // Widen viewport if equation exceeds initial viewport so wide equations are never cropped
      const neededWidth = Math.ceil(box.x + box.width + 48);
      const neededHeight = Math.ceil(box.y + box.height + 48);
      if (
        neededWidth > initialViewportWidth ||
        neededHeight > initialViewportHeight
      ) {
        await activePage.setViewport({
          width: Math.max(initialViewportWidth, neededWidth),
          height: Math.max(initialViewportHeight, neededHeight),
          deviceScaleFactor,
        });
        box = (await target.boundingBox()) || box;
      }

      const dir = await ensureTempDir();
      counter += 1;
      const outPath = join(dir, `math-${counter}.png`);
      await target.screenshot({
        path: outPath,
        type: "png",
        omitBackground: true,
      });

      return {
        path: outPath,
        width: Math.ceil(box.width),
        height: Math.ceil(box.height),
      };
    } catch (renderError) {
      return {
        path: null,
        error: renderError?.message || "Failed to render KaTeX display math",
      };
    }
  }

  async function close() {
    closed = true;
    const pendingInit = initPromise;
    initPromise = null;
    if (pendingInit) {
      await pendingInit.catch(() => null);
    }

    const activeBrowser = browser;
    const activeTempDir = tempDir;
    browser = null;
    page = null;
    tempDir = null;

    try {
      if (activeBrowser) {
        await activeBrowser.close();
      }
    } catch (closeError) {
      console.warn(`PPTX browser helper close failed: ${closeError.message}`);
    } finally {
      if (activeTempDir) {
        await rm(activeTempDir, { force: true, recursive: true }).catch(
          () => {},
        );
      }
    }
  }

  return { svgRenderer, mathRenderer, close };
}

/**
 * Compute pixel width/height for rasterizing an SVG while preserving aspect ratio
 * from viewBox or explicit width/height attributes.
 */
function extractSvgDimensions(svgText, maxW, maxH) {
  const openTagMatch = svgText.match(/<svg\b[^>]*>/i);
  const tag = openTagMatch ? openTagMatch[0] : "";

  let aspect = null;

  const viewBoxMatch = tag.match(
    /\bviewBox\s*=\s*["']\s*[-+\d.]+\s+[-+\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i,
  );
  if (viewBoxMatch) {
    const vbW = parseFloat(viewBoxMatch[1]);
    const vbH = parseFloat(viewBoxMatch[2]);
    if (vbW > 0 && vbH > 0) {
      aspect = vbW / vbH;
    }
  }

  if (!aspect) {
    const wMatch = tag.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i);
    const hMatch = tag.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
    if (wMatch && hMatch) {
      const wVal = parseFloat(wMatch[1]);
      const hVal = parseFloat(hMatch[1]);
      if (wVal > 0 && hVal > 0) {
        aspect = wVal / hVal;
      }
    }
  }

  if (!aspect || !Number.isFinite(aspect)) {
    return { width: maxW, height: maxH };
  }

  if (maxW / maxH > aspect) {
    return {
      width: Math.max(16, Math.round(maxH * aspect)),
      height: Math.max(16, Math.round(maxH)),
    };
  }
  return {
    width: Math.max(16, Math.round(maxW)),
    height: Math.max(16, Math.round(maxW / aspect)),
  };
}
