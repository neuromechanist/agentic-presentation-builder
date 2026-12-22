import { existsSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { dirname, extname, resolve as resolvePath, basename } from "node:path";
import { JSDOM } from "jsdom";
import PptxGenJS from "pptxgenjs";
import { markdownToHtml } from "../utils/markdown.js";
import { getTheme } from "../utils/theme.js";
import { createPptxBrowserRenderers } from "./pptx-browser-helpers.js";
import {
  latexToUnicode,
  protectInlineMath,
  splitTextAndDisplayMath,
} from "./pptx-math.js";

/**
 * Native PPTX exporter.
 *
 * Maps the presentation JSON schema directly to PowerPoint objects
 * (text runs, bullets, shapes, tables, images) instead of embedding
 * slide screenshots. Respects deck themes and customTheme, rasterizes
 * SVG assets and KaTeX display math via optional lazy headless Chrome,
 * and returns structured diagnostics.
 */

const FONT_SIZE_MAP = {
  xxl: 54,
  xl: 40,
  large: 28,
  medium: 20,
  small: 14,
};

const PTS_PER_INCH = 72;
const MIN_FONT_SIZE = 8;
const MIN_TABLE_FONT_SIZE = 10;

const SYSTEM_FONT_TOKENS = new Set([
  "-apple-system",
  "blinkmacsystemfont",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "sf mono",
]);

const GENERIC_FONT_MAP = {
  "sans-serif": "Calibri",
  serif: "Georgia",
  monospace: "Courier New",
};

const LIGHT_CALLOUT_STYLES = {
  tip: { bg: "ECFDF5", border: "059669", title: "065F46", text: "064E3B" },
  warning: { bg: "FFFBEB", border: "F59E0B", title: "92400E", text: "451A03" },
  important: {
    bg: "FEF2F2",
    border: "DC2626",
    title: "991B1B",
    text: "450A0A",
  },
  note: { bg: "EFF6FF", border: "3B82F6", title: "1D4ED8", text: "1E3A8A" },
  info: { bg: "EEF2FF", border: "6366F1", title: "4338CA", text: "1E1B4B" },
  success: { bg: "DCFCE7", border: "16A34A", title: "166534", text: "14532D" },
  danger: { bg: "FEE2E2", border: "DC2626", title: "991B1B", text: "450A0A" },
  caution: { bg: "FEF2F2", border: "B91C1C", title: "991B1B", text: "450A0A" },
};

const DARK_CALLOUT_STYLES = {
  tip: { bg: "064E3B", border: "10B981", title: "6EE7B7", text: "ECFDF5" },
  warning: { bg: "451A03", border: "F59E0B", title: "FCD34D", text: "FEF3C7" },
  important: {
    bg: "450A0A",
    border: "EF4444",
    title: "FCA5A5",
    text: "FEE2E2",
  },
  note: { bg: "1E3A5F", border: "60A5FA", title: "93C5FD", text: "EFF6FF" },
  info: { bg: "1E1B4B", border: "818CF8", title: "C7D2FE", text: "EEF2FF" },
  success: { bg: "14532D", border: "22C55E", title: "86EFAC", text: "DCFCE7" },
  danger: { bg: "450A0A", border: "EF4444", title: "FCA5A5", text: "FEE2E2" },
  caution: { bg: "450A0A", border: "F87171", title: "FCA5A5", text: "FEE2E2" },
};

const LIGHT_ALERT_COLORS = {
  note: { title: "1D4ED8", body: "1E3A8A" },
  tip: { title: "047857", body: "065F46" },
  important: { title: "7C3AED", body: "4C1D95" },
  warning: { title: "B45309", body: "78350F" },
  caution: { title: "B91C1C", body: "7F1D1D" },
};

const DARK_ALERT_COLORS = {
  note: { title: "60A5FA", body: "DBEAFE" },
  tip: { title: "34D399", body: "D1FAE5" },
  important: { title: "C084FC", body: "EDE9FE" },
  warning: { title: "FBBF24", body: "FEF3C7" },
  caution: { title: "F87171", body: "FEE2E2" },
};

const TRANSITION_MAP = {
  none: null,
  slide: "push",
  fade: "fade",
  convex: "cover",
  concave: "uncover",
  zoom: "zoom",
};

export async function exportNativePptx({
  presentationPath,
  outputPath,
  mermaidRenderer = null,
  mathRenderer = null,
  svgRenderer = null,
  chromePath = null,
}) {
  const raw = await readFile(presentationPath, "utf-8");
  const data = JSON.parse(raw);
  const presentation = data.presentation;
  const meta = presentation.metadata || {};
  const is4x3 = meta.aspectRatio === "4:3";
  const slideDims = is4x3 ? { w: 10, h: 7.5 } : { w: 13.333, h: 7.5 };
  const theme = resolvePptxTheme(meta);

  const pptx = new PptxGenJS();
  pptx.layout = is4x3 ? "LAYOUT_4x3" : "LAYOUT_WIDE";
  pptx.author = meta.author || "";
  pptx.company = "Casual-Vibers";
  pptx.subject = meta.description || "";
  pptx.title = meta.title || basename(outputPath);

  const baseDir = dirname(resolvePath(presentationPath));
  const warnings = [];
  const branding = meta.branding?.logo || null;

  const needsBrowserHelper = !svgRenderer || !mathRenderer;
  const browserRenderers = needsBrowserHelper
    ? createPptxBrowserRenderers({ chromePath })
    : null;

  const ctx = {
    baseDir,
    mermaidRenderer,
    mathRenderer: mathRenderer || browserRenderers?.mathRenderer || null,
    svgRenderer: svgRenderer || browserRenderers?.svgRenderer || null,
    dims: slideDims,
    theme,
    branding,
    warnings,
    svgCache: new Map(),
    mathCache: new Map(),
  };

  try {
    for (
      let slideIndex = 0;
      slideIndex < presentation.slides.length;
      slideIndex += 1
    ) {
      const slide = presentation.slides[slideIndex];
      const pptxSlide = pptx.addSlide();

      await applyBackground(pptxSlide, slide.background, slideIndex, ctx);
      applyTransition(pptxSlide, slide.transition, slideIndex, ctx);

      await renderSlideElements(pptxSlide, slide, slideIndex, ctx);
      await addBrandingImage(pptxSlide, branding, slide, slideIndex, ctx);

      const notes = slide.speakerNotes
        ? extractSpeakerNotesText(slide.speakerNotes)
        : "";
      if (notes) {
        pptxSlide.addNotes(notes);
      }
    }

    await mkdir(dirname(outputPath), { recursive: true });
    await pptx.writeFile({ fileName: outputPath });
  } finally {
    await browserRenderers?.close?.();
  }

  if (warnings.length > 0) {
    console.warn(
      `Native PPTX export completed with ${warnings.length} warning(s): ` +
        warnings
          .slice(0, 5)
          .map((w) => `[slide ${w.slideIndex + 1} ${w.code}] ${w.message}`)
          .join("; "),
    );
  }

  return {
    outputPath,
    slideCount: presentation.slides.length,
    warnings,
  };
}

function recordWarning(ctx, slideIndex, code, message) {
  ctx.warnings.push({ slideIndex, code, message });
}

function resolvePptxTheme(meta) {
  const rawTheme = getTheme(meta.theme, meta.customTheme);
  const colors = rawTheme.colors || {};
  const fonts = rawTheme.fonts || {};

  const bg = normalizeHex(colors.background) || "FFFFFF";
  const text = normalizeHex(colors.text) || "1E293B";
  const textSecondary = normalizeHex(colors.textSecondary) || "64748B";
  const primary = normalizeHex(colors.primary) || "2563EB";
  const secondary = normalizeHex(colors.secondary) || "10B981";
  const border = normalizeHex(colors.border) || "E2E8F0";
  const accent = normalizeHex(colors.accent) || "F59E0B";
  const isDark = isDarkHex(bg);

  const headingFont = resolveFontFace(fonts.heading, "Calibri");
  const bodyFont = resolveFontFace(fonts.body, "Calibri");
  const codeFont = meta.customTheme?.fonts?.code
    ? resolveFontFace(meta.customTheme.fonts.code, "Courier New")
    : "Courier New";

  return {
    bg,
    text,
    textSecondary,
    primary,
    secondary,
    border,
    accent,
    isDark,
    headingFont,
    bodyFont,
    codeFont,
    codeBg: isDark ? "1E293B" : "F1F5F9",
    codeBorder: isDark ? border : "CBD5E1",
    codeText: isDark ? text : "0F172A",
    tableHeaderBg: primary,
    tableHeaderText: isDarkHex(primary) ? "FFFFFF" : "0F172A",
    tableRowEvenBg: isDark ? "1E293B" : bg,
    tableRowOddBg: isDark ? "162032" : "F8FAFC",
    tableText: text,
    tableBorder: border,
    placeholderBg: isDark ? "1E293B" : "F1F5F9",
    placeholderBorder: isDark ? border : "CBD5E1",
    placeholderText: textSecondary,
    mermaidFallbackBg: isDark ? "1E293B" : "F8FAFC",
    mermaidFallbackText: isDark ? textSecondary : "475569",
  };
}

function resolveFontFace(cssFontStack, fallback = "Calibri") {
  if (!cssFontStack || typeof cssFontStack !== "string") return fallback;
  const parts = cssFontStack
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);

  for (const token of parts) {
    const lower = token.toLowerCase();
    if (SYSTEM_FONT_TOKENS.has(lower)) continue;
    if (GENERIC_FONT_MAP[lower]) return GENERIC_FONT_MAP[lower];
    return token;
  }

  return fallback;
}

/**
 * Determine whether a 6-digit hex color is dark using WCAG relative luminance.
 * Threshold 0.179 is the exact WCAG contrast crossover between white and dark text.
 */
function isDarkHex(hex) {
  const clean = normalizeHex(hex);
  if (!clean) return false;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const linearize = (c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  const luminance =
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
  return luminance < 0.179;
}

function isSvgAsset(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  if (/^data:image\/svg\+xml/i.test(filePath)) return true;
  const clean = filePath.split("?")[0].split("#")[0];
  return extname(clean).toLowerCase() === ".svg";
}

function normalizeRendererResult(res) {
  if (!res) return { path: null, error: "Renderer returned no output" };
  if (typeof res === "string") return { path: res, error: null };
  if (typeof res === "object" && res.path) {
    return {
      path: res.path,
      width: res.width || null,
      height: res.height || null,
      error: null,
    };
  }
  return {
    path: null,
    error: res.error || "Renderer returned no output",
  };
}

async function rasterizeSvgAsset(svgPath, ctx, slideIndex, { width, height }) {
  const cacheKey = `${svgPath}|${width}x${height}`;
  if (ctx.svgCache.has(cacheKey)) {
    return ctx.svgCache.get(cacheKey);
  }

  if (!ctx.svgRenderer) {
    const failed = { path: null, error: "No SVG rasterizer available" };
    ctx.svgCache.set(cacheKey, failed);
    recordWarning(
      ctx,
      slideIndex,
      "SVG_RASTERIZE_FALLBACK",
      `Could not rasterize SVG "${svgPath}": ${failed.error}`,
    );
    return failed;
  }

  try {
    const raw = await ctx.svgRenderer({ svgPath, width, height });
    const normalized = normalizeRendererResult(raw);
    ctx.svgCache.set(cacheKey, normalized);
    if (!normalized.path) {
      recordWarning(
        ctx,
        slideIndex,
        "SVG_RASTERIZE_FALLBACK",
        `Could not rasterize SVG "${svgPath}": ${normalized.error}`,
      );
    }
    return normalized;
  } catch (error) {
    const failed = {
      path: null,
      error: error?.message || "SVG rasterizer threw an error",
    };
    ctx.svgCache.set(cacheKey, failed);
    recordWarning(
      ctx,
      slideIndex,
      "SVG_RASTERIZE_FALLBACK",
      `Could not rasterize SVG "${svgPath}": ${failed.error}`,
    );
    return failed;
  }
}

async function renderDisplayMathAsset(latex, options, ctx, slideIndex) {
  const cacheKey = `${latex}|${options.color}|${options.fontSize}|${options.maxWidthPx}`;
  if (ctx.mathCache.has(cacheKey)) {
    return ctx.mathCache.get(cacheKey);
  }

  if (!ctx.mathRenderer) {
    const failed = { path: null, error: "No math renderer available" };
    ctx.mathCache.set(cacheKey, failed);
    recordWarning(
      ctx,
      slideIndex,
      "MATH_RENDER_FALLBACK",
      `Fell back to Unicode math for display equation: ${failed.error}`,
    );
    return failed;
  }

  try {
    const raw = await ctx.mathRenderer({ latex, ...options });
    const normalized = normalizeRendererResult(raw);
    ctx.mathCache.set(cacheKey, normalized);
    if (!normalized.path) {
      recordWarning(
        ctx,
        slideIndex,
        "MATH_RENDER_FALLBACK",
        `Fell back to Unicode math for display equation: ${normalized.error}`,
      );
    }
    return normalized;
  } catch (error) {
    const failed = {
      path: null,
      error: error?.message || "Math renderer threw an error",
    };
    ctx.mathCache.set(cacheKey, failed);
    recordWarning(
      ctx,
      slideIndex,
      "MATH_RENDER_FALLBACK",
      `Fell back to Unicode math for display equation: ${failed.error}`,
    );
    return failed;
  }
}

function brandingExcluded(slideData, branding) {
  if (!branding || !slideData) return true;
  const exclude = branding.exclude || [];
  return exclude.includes(slideData.id) || exclude.includes(slideData.layout);
}

function isBrandingActive(slideData, branding) {
  return Boolean(branding && branding.src && !brandingExcluded(slideData, branding));
}

/**
 * Parse a CSS-ish length ("7%", "48px", "0.5in") into inches.
 * Percentages are relative to `totalIn`; px are converted at 96 px/in.
 */
function lengthToInches(value, totalIn, fallbackIn) {
  if (typeof value !== "string") return fallbackIn;
  const trimmed = value.trim();
  const num = parseFloat(trimmed);
  if (!Number.isFinite(num)) return fallbackIn;
  if (trimmed.endsWith("%")) return (num / 100) * totalIn;
  if (trimmed.endsWith("px")) return num / 96;
  if (trimmed.endsWith("in")) return num;
  if (trimmed.endsWith("rem")) return (num * 16) / 96;
  return num / 96;
}

function computeBrandingGeometry(branding, dims) {
  const { w: slideW, h: slideH } = dims;
  const sizeIn = lengthToInches(branding.size, slideW, 0.07 * slideW);
  const marginIn = lengthToInches(branding.margin, slideW, 0.02 * slideW);
  const position = branding.position || "bottom-left";
  const box = sizeIn;
  const x = position.endsWith("right") ? slideW - marginIn - box : marginIn;
  const y = position.startsWith("top") ? marginIn : slideH - marginIn - box;
  return { x, y, box, sizeIn, marginIn, position };
}

/**
 * Add the persistent branding logo to a slide as a corner image.
 * Mirrors the HTML overlay (metadata.branding.logo) so PPTX export matches
 * the live/PDF rendering. Best-effort: a missing file or unsupported image
 * type is warned and skipped rather than failing the export.
 */
async function addBrandingImage(slide, branding, slideData, slideIndex, ctx) {
  if (!isBrandingActive(slideData, branding)) return;

  const resolved = resolveAssetPath(branding.src, ctx.baseDir);
  if (!isRemoteUrl(resolved) && !existsSync(resolved)) {
    recordWarning(
      ctx,
      slideIndex,
      "MISSING_BRANDING_LOGO",
      `Branding logo not found: "${branding.src}" (resolved to ${resolved})`,
    );
    return;
  }

  const { x, y, box } = computeBrandingGeometry(branding, ctx.dims);
  let imagePath = resolved;

  if (isSvgAsset(resolved)) {
    if (isRemoteUrl(resolved)) {
      recordWarning(
        ctx,
        slideIndex,
        "SVG_RASTERIZE_FALLBACK",
        `Remote SVG branding logo cannot be rasterized offline: "${branding.src}"`,
      );
      return;
    }
    const targetPx = Math.max(128, Math.round(box * 96));
    const raster = await rasterizeSvgAsset(resolved, ctx, slideIndex, {
      width: targetPx,
      height: targetPx,
    });
    if (!raster.path) {
      return;
    }
    imagePath = raster.path;
  }

  const opts = {
    path: imagePath,
    x,
    y,
    w: box,
    h: box,
    sizing: { type: "contain", w: box, h: box },
  };
  const opacity = branding.opacity == null ? 1 : branding.opacity;
  if (opacity < 1) opts.transparency = Math.round((1 - opacity) * 100);

  try {
    slide.addImage(opts);
  } catch (error) {
    recordWarning(
      ctx,
      slideIndex,
      "BRANDING_LOAD_ERROR",
      `Branding image skipped ("${branding.src}"): ${error.message}`,
    );
  }
}

async function applyBackground(slide, background, slideIndex, ctx) {
  if (!background || typeof background !== "string") {
    slide.background = { color: ctx.theme.bg };
    return;
  }

  const hex = normalizeHex(background);
  if (hex) {
    slide.background = { color: hex };
    return;
  }

  const resolved = resolveAssetPath(background, ctx.baseDir);
  if (!isRemoteUrl(resolved) && !existsSync(resolved)) {
    recordWarning(
      ctx,
      slideIndex,
      "MISSING_BACKGROUND_IMAGE",
      `Background image not found: "${background}" (resolved to ${resolved})`,
    );
    slide.background = { color: ctx.theme.bg };
    return;
  }

  let bgPath = resolved;
  if (isSvgAsset(resolved)) {
    if (isRemoteUrl(resolved)) {
      recordWarning(
        ctx,
        slideIndex,
        "SVG_RASTERIZE_FALLBACK",
        `Remote SVG background cannot be rasterized offline: "${background}"`,
      );
      slide.background = { color: ctx.theme.bg };
      return;
    }
    const raster = await rasterizeSvgAsset(resolved, ctx, slideIndex, {
      width: Math.round(ctx.dims.w * 96),
      height: Math.round(ctx.dims.h * 96),
    });
    if (!raster.path) {
      slide.background = { color: ctx.theme.bg };
      return;
    }
    bgPath = raster.path;
  }

  try {
    slide.background = { path: bgPath };
  } catch (error) {
    recordWarning(
      ctx,
      slideIndex,
      "BACKGROUND_LOAD_ERROR",
      `Background image failed ("${background}"): ${error.message}`,
    );
    slide.background = { color: ctx.theme.bg };
  }
}

function applyTransition(slide, transitionKey, slideIndex, ctx) {
  if (!transitionKey) return;
  const mapped = TRANSITION_MAP[transitionKey];
  if (!mapped) return;
  // pptxgenjs exposes slide.transition in recent versions; ignore if unsupported.
  try {
    slide.transition = { type: mapped, speed: "medium" };
  } catch (error) {
    recordWarning(
      ctx,
      slideIndex,
      "TRANSITION_SKIPPED",
      `Slide transition skipped (${transitionKey}): ${error.message}`,
    );
  }
}

async function renderSlideElements(slide, slideData, slideIndex, ctx) {
  const elements = slideData.elements || [];
  const grouped = groupElementsByArea(elements);
  const layoutRects = computeAreaRects(
    slideData.layout,
    grouped,
    ctx.dims,
    ctx.branding,
    slideData,
  );

  for (const [area, elems] of Object.entries(grouped)) {
    const areaRect = layoutRects[area] || layoutRects.content || null;
    if (!areaRect) continue;

    const distributed = distributeRects(areaRect, elems);
    const isTitleCenter = slideData.layout === "title" && area === "center";
    for (let i = 0; i < elems.length; i += 1) {
      const element = elems[i];
      const rect = distributed[i];
      await addElement(slide, element, rect, {
        ...ctx,
        slideIndex,
        area,
        isTitleCenter,
      });
    }
  }
}

function groupElementsByArea(elements) {
  const grouped = {};
  for (const element of elements) {
    const area = element.position?.area || "content";
    if (!grouped[area]) grouped[area] = [];
    grouped[area].push(element);
  }
  for (const area of Object.keys(grouped)) {
    grouped[area].sort(
      (a, b) => (a.position?.order || 0) - (b.position?.order || 0),
    );
  }
  return grouped;
}

function computeAreaRects(
  layout,
  grouped,
  dims,
  branding = null,
  slideData = null,
) {
  const { w, h } = dims;
  const pad = 0.5;
  const headerH = 1.1;
  const footerH = 0.5;

  const hasHeader = Boolean(grouped.header?.length);
  const hasFooter = Boolean(grouped.footer?.length);

  const contentY = hasHeader ? headerH + 0.2 : pad;
  const contentBottom = h - (hasFooter ? footerH + 0.2 : pad);
  const contentH = Math.max(contentBottom - contentY, 1);

  const base = {
    header: { x: pad, y: pad / 2, w: w - 2 * pad, h: headerH },
    footer: { x: pad, y: h - footerH - pad / 2, w: w - 2 * pad, h: footerH },
  };

  if (isBrandingActive(slideData, branding)) {
    const { sizeIn, marginIn, position } = computeBrandingGeometry(
      branding,
      dims,
    );
    const inset = sizeIn + marginIn + 0.15;
    const targetRect = position.startsWith("top") ? base.header : base.footer;

    if (position.endsWith("right")) {
      const rightEdge = Math.min(targetRect.x + targetRect.w, w - inset);
      targetRect.w = Math.max(1, rightEdge - targetRect.x);
    } else {
      const leftEdge = Math.max(targetRect.x, inset);
      const rightEdge = targetRect.x + targetRect.w;
      targetRect.x = leftEdge;
      targetRect.w = Math.max(1, rightEdge - leftEdge);
    }
  }

  if (layout === "title") {
    base.center = { x: pad, y: pad, w: w - 2 * pad, h: h - 2 * pad };
  } else if (layout === "two-column") {
    const columnW = (w - 2 * pad - 0.4) / 2;
    base.left = { x: pad, y: contentY, w: columnW, h: contentH };
    base.right = {
      x: pad + columnW + 0.4,
      y: contentY,
      w: columnW,
      h: contentH,
    };
    base.content = { x: pad, y: contentY, w: w - 2 * pad, h: contentH };
  } else if (layout === "blank") {
    base.content = { x: pad, y: pad, w: w - 2 * pad, h: h - 2 * pad };
  } else {
    // single-column (default)
    base.content = { x: pad, y: contentY, w: w - 2 * pad, h: contentH };
    base.center = { x: pad, y: contentY, w: w - 2 * pad, h: contentH };
  }

  return base;
}

function distributeRects(areaRect, elements) {
  if (elements.length === 0) return [];
  const weights = elements.map(elementHeightWeight);
  const total = weights.reduce((sum, n) => sum + n, 0) || 1;
  let y = areaRect.y;
  return elements.map((_, i) => {
    const h = (areaRect.h * weights[i]) / total;
    const rect = { x: areaRect.x, y, w: areaRect.w, h };
    y += h;
    return rect;
  });
}

function elementHeightWeight(element) {
  switch (element.type) {
    case "text": {
      const size = element.style?.fontSize || "medium";
      if (size === "xxl") return 2.5;
      if (size === "xl") return 2;
      if (size === "large") return 1.4;
      if (size === "small") return 0.9;
      return 1.2;
    }
    case "bullets":
      return Math.max(2, (element.items?.length || 1) * 0.7);
    case "image":
    case "mermaid":
      return 5;
    case "code":
      return 3;
    case "table":
      return Math.max(2, (element.rows?.length || 1) + 1);
    case "callout":
      return 2;
    default:
      return 1;
  }
}

function fitFontSize(
  idealPt,
  rectHeightInches,
  lineCount,
  minFontSize = MIN_FONT_SIZE,
) {
  const availablePts = rectHeightInches * PTS_PER_INCH;
  const lineSpacing = 1.35;
  const padding = 0.15 * PTS_PER_INCH;
  const maxForLines =
    (availablePts - padding) / (Math.max(1, lineCount) * lineSpacing);
  return Math.max(minFontSize, Math.min(idealPt, Math.round(maxForLines)));
}

function countBulletLines(items) {
  let count = 0;
  for (const raw of items) {
    count += 1;
    const item = typeof raw === "string" ? { children: [] } : raw;
    if (item.children?.length) {
      count += countBulletLines(item.children);
    }
  }
  return count;
}

function countTextLines(markdown) {
  if (!markdown) return 1;
  const explicit = (markdown.match(/\n/g) || []).length + 1;
  return Math.max(1, explicit);
}

async function addElement(slide, element, rect, ctx) {
  switch (element.type) {
    case "text":
      await addTextElement(slide, element, rect, ctx);
      break;
    case "bullets":
      addBulletsElement(slide, element, rect, ctx);
      break;
    case "image":
      await addImageElement(slide, element, rect, ctx);
      break;
    case "callout":
      addCalloutElement(slide, element, rect, ctx);
      break;
    case "code":
      addCodeElement(slide, element, rect, ctx);
      break;
    case "table":
      addTableElement(slide, element, rect, ctx);
      break;
    case "mermaid":
      await addMermaidElement(slide, element, rect, ctx);
      break;
    default:
      break;
  }
}

async function addTextElement(slide, element, rect, ctx) {
  const rawContent = element.content || "";
  if (!rawContent.trim()) return;

  const segments = splitTextAndDisplayMath(rawContent);
  const hasDisplayMath = segments.some((seg) => seg.kind === "display-math");

  if (!hasDisplayMath) {
    renderTextBlock(slide, rawContent, element, rect, ctx);
    return;
  }

  const style = element.style || {};
  const idealSize = FONT_SIZE_MAP[style.fontSize] || FONT_SIZE_MAP.medium;
  const color = normalizeHex(style.color) || ctx.theme.text;

  const weights = segments.map((seg) => {
    if (seg.kind === "display-math") {
      const mathLines = (seg.content.match(/\\\\/g) || []).length + 1;
      return Math.max(1.8, mathLines * 1.4);
    }
    return Math.max(1.2, countTextLines(seg.content) * 0.85);
  });

  const gapCount = Math.max(0, segments.length - 1);
  const gap = gapCount > 0 ? Math.min(0.1, (rect.h * 0.12) / gapCount) : 0;
  const usableH = Math.max(0.5, rect.h - gap * gapCount);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;

  let cursorY = rect.y;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const segH = (usableH * weights[i]) / totalWeight;
    const subRect = { x: rect.x, y: cursorY, w: rect.w, h: segH };
    cursorY += segH + gap;

    if (seg.kind === "text") {
      renderTextBlock(slide, seg.content, element, subRect, ctx);
    } else {
      await renderDisplayMathBlock(
        slide,
        seg.content,
        { idealSize, color },
        subRect,
        ctx,
      );
    }
  }
}

function renderTextBlock(slide, markdown, element, rect, ctx) {
  const runs = markdownToTextRuns(markdown, ctx.theme);
  if (runs.length === 0) return;

  const style = element.style || {};
  const idealSize = FONT_SIZE_MAP[style.fontSize] || FONT_SIZE_MAP.medium;
  const lineCount = countTextLines(markdown);
  const fontSize = fitFontSize(idealSize, rect.h, lineCount);
  const align = style.alignment || "left";
  const color = normalizeHex(style.color) || ctx.theme.text;
  const bold = style.fontWeight === "bold";
  const isHeading =
    ctx.area === "header" ||
    markdown.trim().startsWith("#") ||
    style.fontSize === "xl" ||
    style.fontSize === "xxl";
  const fontFace = isHeading ? ctx.theme.headingFont : ctx.theme.bodyFont;
  const valign = ctx.isTitleCenter ? "middle" : "top";

  applyBaseOptions(runs, { fontSize, color, bold, fontFace });

  slide.addText(runs, {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    align,
    valign,
    fontSize,
    fontFace,
    color,
    bold,
    shrinkText: true,
  });
}

async function renderDisplayMathBlock(slide, latex, styleOpts, rect, ctx) {
  const rendered = await renderDisplayMathAsset(
    latex,
    {
      color: styleOpts.color,
      fontSize: Math.max(18, Math.min(34, styleOpts.idealSize + 4)),
      maxWidthPx: Math.max(300, Math.round(rect.w * 96)),
    },
    ctx,
    ctx.slideIndex,
  );

  if (rendered.path) {
    const placement = fitCenteredBox(
      rect,
      rendered.width,
      rendered.height,
      96,
    );
    slide.addImage({
      path: rendered.path,
      x: placement.x,
      y: placement.y,
      w: placement.w,
      h: placement.h,
      sizing: { type: "contain", w: placement.w, h: placement.h },
    });
    return;
  }

  // Fallback to centered editable Unicode math
  const unicodeMath = latexToUnicode(latex);
  const fontSize = fitFontSize(styleOpts.idealSize, rect.h, 1);
  slide.addText(
    [
      {
        text: unicodeMath,
        options: {
          italic: true,
          fontFace: "Cambria Math",
          fontSize,
          color: styleOpts.color,
        },
      },
    ],
    {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      align: "center",
      valign: "middle",
      fontSize,
      fontFace: "Cambria Math",
      color: styleOpts.color,
      shrinkText: true,
    },
  );
}

/**
 * Center a rasterized image (such as a KaTeX equation) inside a target rect
 * without upscaling small equations excessively or distorting aspect ratio.
 */
function fitCenteredBox(rect, pxW, pxH, dpi = 96) {
  if (!pxW || !pxH || pxW <= 0 || pxH <= 0) {
    return { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  }
  const natW = pxW / dpi;
  const natH = pxH / dpi;
  const scale = Math.min(rect.w / natW, rect.h / natH, 1.35);
  const w = natW * scale;
  const h = natH * scale;
  return {
    x: rect.x + (rect.w - w) / 2,
    y: rect.y + (rect.h - h) / 2,
    w,
    h,
  };
}

function resolveBulletOption(bulletStyle) {
  switch (bulletStyle) {
    case "none":
      return undefined;
    case "number":
      return { type: "number" };
    case "circle":
      return { characterCode: "25E6" };
    case "square":
      return { characterCode: "25AA" };
    default:
      return true;
  }
}

function addBulletsElement(slide, element, rect, ctx) {
  const style = element.style || {};
  const idealSize = FONT_SIZE_MAP[style.fontSize] || FONT_SIZE_MAP.medium;
  const lineCount = countBulletLines(element.items || []);
  const fontSize = fitFontSize(idealSize, rect.h, lineCount);
  const color = normalizeHex(style.color) || ctx.theme.text;
  const fontFace = ctx.theme.bodyFont;
  const bulletOption = resolveBulletOption(element.bulletStyle);

  const paragraphs = flattenBullets(
    element.items || [],
    0,
    bulletOption,
    fontSize,
    color,
    fontFace,
    ctx.theme,
  );
  if (paragraphs.length === 0) return;

  const paraSpace = Math.max(2, Math.min(6, Math.round(fontSize * 0.3)));
  slide.addText(paragraphs, {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    valign: "top",
    fontSize,
    fontFace,
    color,
    paraSpaceAfter: paraSpace,
    shrinkText: true,
  });
}

function flattenBullets(
  items,
  indentLevel,
  bulletOption,
  fontSize,
  color,
  fontFace,
  theme,
) {
  const paragraphs = [];
  for (const raw of items) {
    const item = typeof raw === "string" ? { text: raw, children: [] } : raw;
    const runs = markdownToTextRuns(item.text || "", theme);
    if (runs.length === 0) {
      runs.push({ text: "", options: {} });
    }
    applyBaseOptions(runs, { fontSize, color, fontFace });

    const firstOpts = { ...runs[0].options, indentLevel };
    if (bulletOption !== undefined) {
      firstOpts.bullet = bulletOption;
    } else {
      delete firstOpts.bullet;
    }
    runs[0].options = firstOpts;

    runs[runs.length - 1].options = {
      ...runs[runs.length - 1].options,
      breakLine: true,
    };
    paragraphs.push(...runs);

    const children = item.children || [];
    if (children.length > 0) {
      paragraphs.push(
        ...flattenBullets(
          children,
          indentLevel + 1,
          bulletOption,
          fontSize,
          color,
          fontFace,
          theme,
        ),
      );
    }
  }
  return paragraphs;
}

async function addImageElement(slide, element, rect, ctx) {
  if (!element.src) return;
  const resolved = resolveAssetPath(element.src, ctx.baseDir);
  const imageH = Math.max(0.5, rect.h - (element.caption ? 0.4 : 0));

  if (!isRemoteUrl(resolved) && !existsSync(resolved)) {
    recordWarning(
      ctx,
      ctx.slideIndex,
      "MISSING_IMAGE",
      `Image not found: "${element.src}" (resolved to ${resolved})`,
    );
    renderMissingImagePlaceholder(slide, element, rect, imageH, ctx.theme);
  } else {
    let imagePath = resolved;
    let skipEmbed = false;

    if (isSvgAsset(resolved)) {
      if (isRemoteUrl(resolved)) {
        recordWarning(
          ctx,
          ctx.slideIndex,
          "SVG_RASTERIZE_FALLBACK",
          `Remote SVG image cannot be rasterized offline: "${element.src}"`,
        );
        renderMissingImagePlaceholder(slide, element, rect, imageH, ctx.theme);
        skipEmbed = true;
      } else {
        const raster = await rasterizeSvgAsset(resolved, ctx, ctx.slideIndex, {
          width: Math.max(128, Math.round(rect.w * 96)),
          height: Math.max(128, Math.round(imageH * 96)),
        });
        if (raster.path) {
          imagePath = raster.path;
        } else {
          renderMissingImagePlaceholder(
            slide,
            element,
            rect,
            imageH,
            ctx.theme,
          );
          skipEmbed = true;
        }
      }
    }

    if (!skipEmbed) {
      try {
        slide.addImage({
          path: imagePath,
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: imageH,
          sizing: { type: "contain", w: rect.w, h: imageH },
        });
      } catch (error) {
        recordWarning(
          ctx,
          ctx.slideIndex,
          "IMAGE_LOAD_ERROR",
          `Failed to add image "${element.src}": ${error.message}`,
        );
        renderMissingImagePlaceholder(slide, element, rect, imageH, ctx.theme);
      }
    }
  }

  if (element.caption) {
    const captionRuns = markdownToTextRuns(element.caption, ctx.theme);
    applyBaseOptions(captionRuns, {
      fontSize: 14,
      italic: true,
      color: ctx.theme.textSecondary,
      fontFace: ctx.theme.bodyFont,
    });
    slide.addText(captionRuns, {
      x: rect.x,
      y: rect.y + rect.h - 0.4,
      w: rect.w,
      h: 0.4,
      align: "center",
      valign: "top",
      fontSize: 14,
      fontFace: ctx.theme.bodyFont,
      italic: true,
      color: ctx.theme.textSecondary,
    });
  }
}

function renderMissingImagePlaceholder(slide, element, rect, imageH, theme) {
  slide.addShape("rect", {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: imageH,
    fill: { color: theme.placeholderBg },
    line: { color: theme.placeholderBorder, width: 1, dashType: "dash" },
  });
  slide.addText(`[image missing: ${element.src}]`, {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: imageH,
    align: "center",
    valign: "middle",
    fontSize: 14,
    fontFace: theme.bodyFont,
    italic: true,
    color: theme.placeholderText,
  });
}

function addCalloutElement(slide, element, rect, ctx) {
  const type = (element.calloutType || "info").toLowerCase();
  const paletteMap = ctx.theme.isDark
    ? DARK_CALLOUT_STYLES
    : LIGHT_CALLOUT_STYLES;
  const palette = paletteMap[type] || paletteMap.info;

  slide.addShape("roundRect", {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    fill: { color: palette.bg },
    line: { color: palette.border, width: 2 },
    rectRadius: 0.1,
  });

  const innerH = Math.max(0.4, rect.h - 0.35);
  const titleLines = element.title ? 1 : 0;
  const contentLines = countTextLines(element.content);
  const totalLines = titleLines + contentLines;
  const titleSize = fitFontSize(20, innerH, totalLines);
  const bodySize = fitFontSize(18, innerH, totalLines);

  const runs = [];
  if (element.title) {
    runs.push({
      text: element.title,
      options: {
        bold: true,
        fontSize: titleSize,
        fontFace: ctx.theme.headingFont,
        color: palette.title,
        breakLine: true,
      },
    });
  }
  const contentRuns = markdownToTextRuns(element.content || "", ctx.theme);
  applyBaseOptions(contentRuns, {
    fontSize: bodySize,
    color: palette.text,
    fontFace: ctx.theme.bodyFont,
  });
  runs.push(...contentRuns);

  if (runs.length === 0) return;

  slide.addText(runs, {
    x: rect.x + 0.25,
    y: rect.y + 0.175,
    w: Math.max(0.5, rect.w - 0.5),
    h: innerH,
    valign: "top",
    shrinkText: true,
  });
}

function addCodeElement(slide, element, rect, ctx) {
  const code = element.code || "";
  const caption = element.caption || "";
  const captionH = caption ? 0.4 : 0;
  const codeH = Math.max(0.5, rect.h - captionH);
  const codeLines = (code.match(/\n/g) || []).length + 1;
  const fontSize = fitFontSize(14, codeH - 0.2, codeLines);

  if (caption) {
    const captionSize = fitFontSize(14, captionH, 1);
    slide.addText(caption, {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: captionH,
      fontSize: captionSize,
      fontFace: ctx.theme.bodyFont,
      italic: true,
      color: ctx.theme.textSecondary,
    });
  }

  slide.addShape("rect", {
    x: rect.x,
    y: rect.y + captionH,
    w: rect.w,
    h: codeH,
    fill: { color: ctx.theme.codeBg },
    line: { color: ctx.theme.codeBorder, width: 1 },
  });

  slide.addText(code, {
    x: rect.x + 0.15,
    y: rect.y + captionH + 0.1,
    w: Math.max(0.5, rect.w - 0.3),
    h: Math.max(0.3, codeH - 0.2),
    fontFace: ctx.theme.codeFont,
    fontSize,
    color: ctx.theme.codeText,
    valign: "top",
    paraSpaceAfter: 0,
    shrinkText: true,
  });
}

function addTableElement(slide, element, rect, ctx) {
  const headers = element.headers || [];
  const rows = element.rows || [];
  if (headers.length === 0 && rows.length === 0) return;

  const captionH = element.caption ? 0.4 : 0;
  const tableH = Math.max(0.8, rect.h - captionH);
  const totalRows = (headers.length > 0 ? 1 : 0) + rows.length;
  const colCount = Math.max(
    headers.length,
    ...rows.map((row) => row.length),
    1,
  );
  const rowH = tableH / Math.max(1, totalRows);
  const colW = rect.w / colCount;

  // Estimate wrapped lines per cell based on column width and longest cell text
  let maxCellLen = 1;
  for (const h of headers) {
    maxCellLen = Math.max(maxCellLen, String(h).length);
  }
  for (const row of rows) {
    for (const cell of row) {
      maxCellLen = Math.max(maxCellLen, String(cell).length);
    }
  }
  const charsPerLine = Math.max(8, Math.floor((colW - 0.2) * 10));
  const estLinesPerCell = Math.max(1, Math.ceil(maxCellLen / charsPerLine));
  const densityIdeal = colCount >= 5 ? 12 : colCount >= 4 ? 13 : 14;
  const fontSize = fitFontSize(
    densityIdeal,
    rowH,
    Math.min(3, estLinesPerCell),
    MIN_TABLE_FONT_SIZE,
  );

  const cellMargin = [0.06, 0.1, 0.06, 0.1];

  const headerRow = headers.map((cell) => ({
    text: formatInlineTableCell(cell),
    options: {
      bold: true,
      color: ctx.theme.tableHeaderText,
      fill: { color: ctx.theme.tableHeaderBg },
      fontFace: ctx.theme.bodyFont,
      fontSize,
      align: "left",
      valign: "middle",
      margin: cellMargin,
    },
  }));
  const bodyRows = rows.map((row, rowIdx) =>
    row.map((cell) => ({
      text: formatInlineTableCell(cell),
      options: {
        fontSize,
        fontFace: ctx.theme.bodyFont,
        color: ctx.theme.tableText,
        fill: {
          color:
            rowIdx % 2 === 0
              ? ctx.theme.tableRowEvenBg
              : ctx.theme.tableRowOddBg,
        },
        align: "left",
        valign: "middle",
        margin: cellMargin,
      },
    })),
  );

  const tableData = headerRow.length > 0 ? [headerRow, ...bodyRows] : bodyRows;

  if (element.caption) {
    slide.addText(element.caption, {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: captionH,
      fontSize: 14,
      fontFace: ctx.theme.bodyFont,
      italic: true,
      color: ctx.theme.textSecondary,
    });
  }

  slide.addTable(tableData, {
    x: rect.x,
    y: rect.y + captionH,
    w: rect.w,
    h: tableH,
    border: { pt: 1, color: ctx.theme.tableBorder },
    autoPage: false,
  });
}

function formatInlineTableCell(cell) {
  const str = String(cell ?? "");
  const { text, tokens, prefix, suffix } = protectInlineMath(str);
  if (tokens.length === 0) return str;
  const tokenRegex = new RegExp(`${prefix}(\\d+)${suffix}`, "g");
  return text.replace(tokenRegex, (_, idxStr) => {
    const token = tokens[Number(idxStr)];
    return token ? latexToUnicode(token.latex) : "";
  });
}

async function addMermaidElement(slide, element, rect, ctx) {
  if (ctx.mermaidRenderer) {
    try {
      const pngPath = await ctx.mermaidRenderer({
        diagram: element.diagram,
        theme: element.theme || "default",
        slideIndex: ctx.slideIndex,
      });
      if (pngPath) {
        slide.addImage({
          path: pngPath,
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          sizing: { type: "contain", w: rect.w, h: rect.h },
        });
        return;
      }
      recordWarning(
        ctx,
        ctx.slideIndex,
        "MERMAID_FALLBACK",
        "Mermaid renderer returned no image; rendered diagram source placeholder",
      );
    } catch (error) {
      recordWarning(
        ctx,
        ctx.slideIndex,
        "MERMAID_FALLBACK",
        `Mermaid render failed: ${error.message}`,
      );
    }
  } else {
    recordWarning(
      ctx,
      ctx.slideIndex,
      "MERMAID_FALLBACK",
      "No Mermaid renderer supplied; rendered diagram source placeholder",
    );
  }

  slide.addShape("rect", {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    fill: { color: ctx.theme.mermaidFallbackBg },
    line: { color: ctx.theme.placeholderBorder, width: 1 },
  });
  slide.addText(element.diagram || "[mermaid diagram]", {
    x: rect.x + 0.15,
    y: rect.y + 0.15,
    w: Math.max(0.5, rect.w - 0.3),
    h: Math.max(0.3, rect.h - 0.3),
    fontFace: ctx.theme.codeFont,
    fontSize: 12,
    color: ctx.theme.mermaidFallbackText,
    valign: "top",
  });
}

function markdownToTextRuns(markdown, theme = null) {
  const source = (markdown || "").trim();
  if (!source) return [];

  const {
    text: protectedMd,
    tokens: mathTokens,
    prefix: mathPrefix,
    suffix: mathSuffix,
  } = protectInlineMath(source);
  const mathTokenRegex =
    mathTokens.length > 0
      ? new RegExp(`${mathPrefix}(\\d+)${mathSuffix}`, "g")
      : null;

  const html = markdownToHtml(protectedMd).trim();
  const dom = new JSDOM(`<div id="root">${html}</div>`);
  const root = dom.window.document.getElementById("root");
  const runs = [];
  const blockTags = new Set([
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "div",
    "blockquote",
    "pre",
  ]);
  const alertColorMap = theme?.isDark ? DARK_ALERT_COLORS : LIGHT_ALERT_COLORS;
  const codeFont = theme?.codeFont || "Courier New";

  const pushTextWithMath = (text, state) => {
    if (!text) return;
    if (!mathTokenRegex || state.code) {
      const opts = {
        bold: state.bold,
        italic: state.italic,
        underline: state.underline ? { style: "sng" } : undefined,
        fontFace: state.code ? codeFont : undefined,
      };
      if (state.color) opts.color = state.color;
      runs.push({ text, options: opts });
      return;
    }

    mathTokenRegex.lastIndex = 0;
    let lastIndex = 0;
    let match;
    while ((match = mathTokenRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        const plain = text.slice(lastIndex, match.index);
        const opts = {
          bold: state.bold,
          italic: state.italic,
          underline: state.underline ? { style: "sng" } : undefined,
        };
        if (state.color) opts.color = state.color;
        runs.push({ text: plain, options: opts });
      }
      const token = mathTokens[Number(match[1])];
      if (token) {
        const unicode = latexToUnicode(token.latex);
        const mathOpts = {
          bold: state.bold,
          italic: true,
          underline: state.underline ? { style: "sng" } : undefined,
          fontFace: "Cambria Math",
        };
        if (state.color) mathOpts.color = state.color;
        runs.push({ text: unicode, options: mathOpts });
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      const trailing = text.slice(lastIndex);
      const opts = {
        bold: state.bold,
        italic: state.italic,
        underline: state.underline ? { style: "sng" } : undefined,
      };
      if (state.color) opts.color = state.color;
      runs.push({ text: trailing, options: opts });
    }
  };

  const walk = (node, state) => {
    const children = Array.from(node.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      const lastChild = i === children.length - 1;

      if (child.nodeType === 3) {
        const text = child.textContent;
        if (!text) continue;
        if (node === root && !text.trim()) continue;
        pushTextWithMath(text, state);
      } else if (child.nodeType === 1) {
        const tag = child.tagName.toLowerCase();
        const classList = child.classList;

        // GitHub-style markdown alert container
        if (classList?.contains("markdown-alert")) {
          const alertType =
            Array.from(classList)
              .find((cls) => cls.startsWith("markdown-alert-"))
              ?.replace("markdown-alert-", "") || "note";
          const alertPalette = alertColorMap[alertType] || alertColorMap.note;

          const prevRun = runs[runs.length - 1];
          if (prevRun && !prevRun.options.breakLine) {
            prevRun.options = { ...prevRun.options, breakLine: true };
          }

          walk(child, {
            ...state,
            alertPalette,
            color: alertPalette.body,
          });

          if (!lastChild) {
            const lastRun = runs[runs.length - 1];
            if (lastRun) {
              lastRun.options = { ...lastRun.options, breakLine: true };
            }
          }
          continue;
        }

        // GitHub-style markdown alert title
        if (classList?.contains("markdown-alert-title")) {
          const titleText = (child.textContent || "").trim();
          if (titleText) {
            runs.push({
              text: `▎ ${titleText.toUpperCase()}`,
              options: {
                bold: true,
                italic: false,
                color: state.alertPalette?.title || state.color,
                breakLine: !lastChild,
              },
            });
          }
          continue;
        }

        const nextState = { ...state };
        if (tag === "strong" || tag === "b") nextState.bold = true;
        if (/^h[1-6]$/.test(tag)) nextState.bold = true;
        if (tag === "em" || tag === "i") nextState.italic = true;
        if (tag === "u") nextState.underline = true;
        if (tag === "code" || tag === "pre") nextState.code = true;
        if (tag === "br") {
          const lastRun = runs[runs.length - 1];
          if (lastRun) {
            lastRun.options = { ...lastRun.options, breakLine: true };
          }
          continue;
        }
        walk(child, nextState);
        if (blockTags.has(tag) && !lastChild) {
          const lastRun = runs[runs.length - 1];
          if (lastRun) {
            lastRun.options = { ...lastRun.options, breakLine: true };
          }
        }
      }
    }
  };

  walk(root, {
    bold: false,
    italic: false,
    underline: false,
    code: false,
    color: null,
    alertPalette: null,
  });
  return runs;
}

function applyBaseOptions(runs, base) {
  for (const run of runs) {
    run.options = {
      ...base,
      ...run.options,
      bold: run.options.bold || base.bold || false,
      italic: run.options.italic || base.italic || false,
    };
    if (!run.options.color && base.color) {
      run.options.color = base.color;
    }
    if (!run.options.fontSize && base.fontSize) {
      run.options.fontSize = base.fontSize;
    }
    if (!run.options.fontFace && base.fontFace) {
      run.options.fontFace = base.fontFace;
    }
  }
}

function extractSpeakerNotesText(markdown) {
  if (!markdown) return "";
  const html = markdownToHtml(markdown);
  const dom = new JSDOM(`<div>${html}</div>`);
  return dom.window.document.body.textContent.trim();
}

function resolveAssetPath(src, baseDir) {
  if (isRemoteUrl(src)) return src;

  if (src.startsWith("/")) {
    if (existsSync(src)) return src;
    const trimmed = src.replace(/^\/+/, "");
    const candidates = [
      resolvePath(process.cwd(), trimmed),
      resolvePath(baseDir, trimmed),
      resolvePath(baseDir, "..", trimmed),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return candidates[0];
  }

  return resolvePath(baseDir, src);
}

function isRemoteUrl(src) {
  return /^https?:\/\//i.test(src) || /^data:/i.test(src);
}

function normalizeHex(color) {
  if (!color || typeof color !== "string") return null;
  const trimmed = color.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return hex
        .split("")
        .map((c) => c + c)
        .join("")
        .toUpperCase();
    }
    if (hex.length === 6 || hex.length === 8) {
      return hex.slice(0, 6).toUpperCase();
    }
  }
  // Accept bare hex
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toUpperCase();
  return null;
}
