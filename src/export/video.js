import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import puppeteer from "puppeteer-core";
import { resolveChromeExecutablePath } from "../utils/chrome.js";
import { resolveFfmpegExecutablePath } from "../utils/ffmpeg.js";
import { startLocalPresentationServer } from "../utils/local-presentation-server.js";
import { validatePresentation } from "../validator/index.js";

const execFileAsync = promisify(execFile);

export const MAX_XFADE_FRAMES = 40;
const SUPPORTED_VIDEO_FORMATS = new Set(["mp4", "webm"]);
const DEFAULT_FPS = 30;
const DEFAULT_SLIDE_DURATION = 4;
const DEFAULT_FRAGMENT_DURATION = 1.5;
const DEFAULT_TRANSITION_DURATION = 0.4;
const DEFAULT_WAIT_MS = 400;

/**
 * Enforce even integer dimensions (>= 2) required by yuv420p encoders.
 * @param {number} width
 * @param {number} height
 * @returns {{ width: number, height: number }}
 */
export function normalizeVideoDimensions(width, height) {
  const numericWidth = Number(width);
  const numericHeight = Number(height);

  if (!Number.isFinite(numericWidth) || numericWidth <= 0) {
    throw new Error(`Invalid video width: ${width}`);
  }

  if (!Number.isFinite(numericHeight) || numericHeight <= 0) {
    throw new Error(`Invalid video height: ${height}`);
  }

  return {
    width: Math.max(2, Math.floor(numericWidth / 2) * 2),
    height: Math.max(2, Math.floor(numericHeight / 2) * 2),
  };
}

/**
 * Build per-slide duration budgets and fragment step expectations.
 * @param {object} presentationData
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function buildVideoTimeline(
  presentationData,
  {
    slideDuration = DEFAULT_SLIDE_DURATION,
    fragmentDuration = DEFAULT_FRAGMENT_DURATION,
    includeFragments = true,
  } = {},
) {
  if (!Number.isFinite(slideDuration) || slideDuration <= 0) {
    throw new Error(`Invalid slideDuration: ${slideDuration}`);
  }

  if (!Number.isFinite(fragmentDuration) || fragmentDuration <= 0) {
    throw new Error(`Invalid fragmentDuration: ${fragmentDuration}`);
  }

  const slides =
    presentationData?.presentation?.slides || presentationData?.slides || [];

  return slides.map((slide, slideIndex) => {
    const slideDurationSec =
      typeof slide?.duration === "number" &&
      Number.isFinite(slide.duration) &&
      slide.duration > 0
        ? slide.duration
        : slideDuration;
    const fragmentSteps = includeFragments ? countFragmentSteps(slide) : 0;
    const expectedSteps = 1 + fragmentSteps;

    return {
      slideIndex,
      slideId: slide?.id || `slide-${slideIndex}`,
      slideDurationSec,
      fragmentDurationSec: fragmentDuration,
      expectedSteps,
      isSlideBoundary: slideIndex > 0,
      totalDurationSec: fragmentSteps * fragmentDuration + slideDurationSec,
    };
  });
}

/**
 * Generate an FFmpeg concat demuxer manifest for still image frames.
 * Repeats the final frame without a duration line as required by the concat demuxer.
 * @param {Array<{ path: string, duration: number }>} frames
 * @returns {string}
 */
export function buildConcatManifest(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("Cannot build concat manifest without frames");
  }

  const lines = ["ffconcat version 1.0"];

  for (const frame of frames) {
    lines.push(`file '${escapeConcatPath(frame.path)}'`);
    lines.push(`duration ${formatSeconds(frame.duration)}`);
  }

  const lastFrame = frames[frames.length - 1];
  lines.push(`file '${escapeConcatPath(lastFrame.path)}'`);

  return `${lines.join("\n")}\n`;
}

/**
 * Build FFmpeg CLI arguments for encoding captured slide frames into MP4 or WebM.
 * Uses normalized filter_complex + xfade on slide boundaries when transitionDuration > 0
 * and frames.length is in [2, MAX_XFADE_FRAMES]; falls back to concat demuxer otherwise.
 * @param {object} options
 * @returns {{ args: string[], mode: "xfade"|"concat", concatManifest: string|null, fallbackReason: string|null }}
 */
export function buildFfmpegArgs({
  format,
  frames,
  outputPath,
  fps = DEFAULT_FPS,
  transitionDuration = DEFAULT_TRANSITION_DURATION,
  concatManifestPath = null,
}) {
  const normalizedFormat = String(format || "").toLowerCase();
  if (!SUPPORTED_VIDEO_FORMATS.has(normalizedFormat)) {
    throw new Error(
      `Unsupported video format: ${format} (expected mp4 or webm)`,
    );
  }

  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("Cannot build FFmpeg arguments without at least one frame");
  }

  if (!outputPath) {
    throw new Error("Missing video outputPath");
  }

  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid fps: ${fps}`);
  }

  if (!Number.isFinite(transitionDuration) || transitionDuration < 0) {
    throw new Error(`Invalid transitionDuration: ${transitionDuration}`);
  }

  const codecArgs = buildCodecArgs(normalizedFormat, fps, outputPath);
  const exceedsXfadeLimit = frames.length > MAX_XFADE_FRAMES;
  const hasSlideBoundaries = frames
    .slice(1)
    .some((frame) => Boolean(frame.isSlideBoundary));
  const useXfade =
    transitionDuration > 0 &&
    frames.length > 1 &&
    !exceedsXfadeLimit &&
    hasSlideBoundaries;

  if (!useXfade) {
    const manifestPath =
      concatManifestPath || join(dirname(outputPath), "concat-manifest.txt");
    const concatManifest = buildConcatManifest(frames);
    const totalDuration = frames.reduce((sum, frame) => sum + frame.duration, 0);
    const fallbackReason =
      transitionDuration > 0 && exceedsXfadeLimit
        ? `Captured ${frames.length} frames (above xfade limit of ${MAX_XFADE_FRAMES}); falling back to concat demuxer without crossfades.`
        : null;

    return {
      mode: "concat",
      concatManifest,
      fallbackReason,
      args: [
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        manifestPath,
        "-vf",
        `fps=${fps},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709`,
        "-t",
        formatSeconds(totalDuration),
        ...codecArgs,
      ],
    };
  }

  const inputArgs = [];
  const filterParts = [];

  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    inputArgs.push(
      "-loop",
      "1",
      "-framerate",
      String(fps),
      "-t",
      formatSeconds(frame.duration),
      "-i",
      frame.path,
    );
    filterParts.push(
      `[${index}:v]fps=${fps},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709,settb=AVTB[v${index}]`,
    );
  }

  let currentLabel = "v0";
  let cumulativeDuration = frames[0].duration;
  const minTransition = 1 / fps;

  for (let index = 1; index < frames.length; index += 1) {
    const prevFrame = frames[index - 1];
    const nextFrame = frames[index];
    const isLast = index === frames.length - 1;
    const outLabel = isLast ? "vout" : `x${index}`;

    if (nextFrame.isSlideBoundary) {
      const pairCap = Math.min(prevFrame.duration, nextFrame.duration) * 0.45;
      const clampedDuration = Math.min(
        Math.max(minTransition, Math.min(transitionDuration, pairCap)),
        Math.min(prevFrame.duration, nextFrame.duration) * 0.49,
      );
      const offset = Math.max(0, cumulativeDuration - clampedDuration);

      filterParts.push(
        `[${currentLabel}][v${index}]xfade=transition=fade:duration=${formatSeconds(clampedDuration)}:offset=${formatSeconds(offset)}[${outLabel}]`,
      );
      cumulativeDuration =
        cumulativeDuration + nextFrame.duration - clampedDuration;
    } else {
      filterParts.push(
        `[${currentLabel}][v${index}]concat=n=2:v=1:a=0,fps=${fps},format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709,settb=AVTB[${outLabel}]`,
      );
      cumulativeDuration += nextFrame.duration;
    }

    currentLabel = outLabel;
  }

  return {
    mode: "xfade",
    concatManifest: null,
    fallbackReason: null,
    args: [
      ...inputArgs,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      `[${currentLabel}]`,
      ...codecArgs,
    ],
  };
}

/**
 * Export a presentation JSON file to playable MP4 (H.264) or WebM (VP9) video.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function exportPresentationToVideo(options) {
  if (!options?.presentationPath) {
    throw new Error("Missing presentation JSON path");
  }

  if (!options?.outputPath) {
    throw new Error("Missing video output path");
  }

  const resolvedPresentationPath = resolve(options.presentationPath);
  const resolvedOutputPath = resolve(options.outputPath);
  const format = resolveVideoFormat(options.format, resolvedOutputPath);
  const fps = options.fps ?? DEFAULT_FPS;
  const slideDuration = options.slideDuration ?? DEFAULT_SLIDE_DURATION;
  const fragmentDuration =
    options.fragmentDuration ?? DEFAULT_FRAGMENT_DURATION;
  const transitionDuration =
    options.transitionDuration ?? DEFAULT_TRANSITION_DURATION;
  const includeFragments = options.includeFragments !== false;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;

  const rawContent = await readFile(resolvedPresentationPath, "utf-8");
  const presentationData = JSON.parse(rawContent);
  const validationResult = validatePresentation(presentationData);

  if (!validationResult.valid) {
    const error = new Error(
      `Presentation validation failed for ${resolvedPresentationPath}`,
    );
    error.validationResult = validationResult;
    error.presentationPath = resolvedPresentationPath;
    throw error;
  }

  const ffmpegPath = resolveFfmpegExecutablePath(options.ffmpegPath);
  const chromePath = resolveChromeExecutablePath(options.chromePath);
  const timeline = buildVideoTimeline(presentationData, {
    slideDuration,
    fragmentDuration,
    includeFragments,
  });

  if (timeline.length === 0) {
    throw new Error("Presentation contains no slides to export");
  }

  const dimensions = resolveTargetDimensions(
    presentationData.presentation?.metadata?.aspectRatio,
    options.width,
    options.height,
  );

  let tempDirectory;
  let browser;
  let runtime;
  let pendingTempOutputPath = null;

  try {
    tempDirectory = await mkdtemp(join(tmpdir(), "agentic-video-export-"));

    browser = await puppeteer.launch({
      args: ["--disable-dev-shm-usage", "--hide-scrollbars"],
      executablePath: chromePath,
      headless: true,
    });

    runtime = await startLocalPresentationServer({
      host: options.host,
      port: options.port,
      presentationPath: resolvedPresentationPath,
    });

    const page = await browser.newPage();
    await page.setViewport({
      width: dimensions.width,
      height: dimensions.height,
      deviceScaleFactor: 1,
    });

    const exportUrl = buildVideoExportUrl(
      runtime.presentationUrl,
      includeFragments,
    );
    await page.goto(exportUrl, { waitUntil: "load" });
    await waitForVideoExportReady(page, waitMs);

    // Ensure Reveal slide & fragment CSS transitions settle immediately before screenshots.
    await page.addStyleTag({
      content: `
        .reveal .slides section,
        .reveal .slides section .fragment,
        .reveal .backgrounds .slide-background {
          transition-duration: 0s !important;
          animation-duration: 0s !important;
        }
      `,
    });

    const frames = await captureVideoFrames({
      page,
      tempDirectory,
      timeline,
      includeFragments,
      waitMs,
    });

    // Release browser & Vite server before FFmpeg encoding starts.
    await closeQuietly(runtime?.server, "Server");
    runtime = null;
    await closeQuietly(browser, "Browser");
    browser = null;

    const outputDir = dirname(resolvedOutputPath);
    await mkdir(outputDir, { recursive: true });
    pendingTempOutputPath = join(
      outputDir,
      `.${basename(resolvedOutputPath)}.${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.tmp`,
    );

    const concatManifestPath = join(tempDirectory, "concat-manifest.txt");
    const ffmpegPlan = buildFfmpegArgs({
      format,
      frames,
      outputPath: pendingTempOutputPath,
      fps,
      transitionDuration,
      concatManifestPath,
    });

    if (ffmpegPlan.fallbackReason) {
      console.warn(`Video export note: ${ffmpegPlan.fallbackReason}`);
    }

    if (ffmpegPlan.mode === "concat" && ffmpegPlan.concatManifest) {
      await writeFile(concatManifestPath, ffmpegPlan.concatManifest, "utf-8");
    }

    await runFfmpeg(ffmpegPath, ffmpegPlan.args, format);

    const outputStat = await stat(pendingTempOutputPath);
    if (!outputStat.isFile() || outputStat.size === 0) {
      throw new Error(
        `Video export produced an empty output file: ${resolvedOutputPath}`,
      );
    }

    await rename(pendingTempOutputPath, resolvedOutputPath);
    pendingTempOutputPath = null;

    return {
      outputPath: resolvedOutputPath,
      format,
      dimensions,
      fps,
      frameCount: frames.length,
      mode: ffmpegPlan.mode,
      size: outputStat.size,
    };
  } finally {
    await closeQuietly(runtime?.server, "Server");
    await closeQuietly(browser, "Browser");
    if (pendingTempOutputPath) {
      await rm(pendingTempOutputPath, { force: true });
    }
    if (tempDirectory) {
      await rm(tempDirectory, { force: true, recursive: true });
    }
  }
}

function resolveVideoFormat(explicitFormat, outputPath) {
  const fromExt = extname(outputPath).toLowerCase().replace(/^\./, "");
  const normalizedExplicit = explicitFormat
    ? String(explicitFormat).toLowerCase()
    : null;

  if (normalizedExplicit && !SUPPORTED_VIDEO_FORMATS.has(normalizedExplicit)) {
    throw new Error(
      `Unsupported video format: ${explicitFormat} (expected mp4 or webm)`,
    );
  }

  if (
    normalizedExplicit &&
    SUPPORTED_VIDEO_FORMATS.has(fromExt) &&
    fromExt !== normalizedExplicit
  ) {
    throw new Error(
      `Output path extension ".${fromExt}" conflicts with --format ${normalizedExplicit}: ${outputPath}`,
    );
  }

  const format = normalizedExplicit || fromExt || "mp4";
  if (!SUPPORTED_VIDEO_FORMATS.has(format)) {
    throw new Error(
      `Unsupported video format: ${format} (expected mp4 or webm)`,
    );
  }

  return format;
}

function resolveTargetDimensions(aspectRatio, requestedWidth, requestedHeight) {
  const base =
    aspectRatio === "4:3"
      ? { width: 1024, height: 768 }
      : { width: 1920, height: 1080 };

  if (requestedWidth != null && requestedHeight != null) {
    return normalizeVideoDimensions(requestedWidth, requestedHeight);
  }

  if (requestedWidth != null) {
    const derivedHeight = Math.round((requestedWidth * base.height) / base.width);
    return normalizeVideoDimensions(requestedWidth, derivedHeight);
  }

  if (requestedHeight != null) {
    const derivedWidth = Math.round((requestedHeight * base.width) / base.height);
    return normalizeVideoDimensions(derivedWidth, requestedHeight);
  }

  return normalizeVideoDimensions(base.width, base.height);
}

function buildVideoExportUrl(presentationUrl, includeFragments) {
  const url = new URL(presentationUrl);
  url.searchParams.set("export", "video");
  url.searchParams.set("fragments", includeFragments ? "1" : "0");
  return url.toString();
}

async function waitForVideoExportReady(page, waitMs) {
  try {
    await page.waitForFunction(
      () => window.__presentationExport?.ready === true,
      { timeout: 20000 },
    );
  } catch (error) {
    throw new Error(
      "Video export timed out after 20s waiting for presentation render. " +
        `Original: ${error.message}`,
    );
  }

  if (waitMs > 0) {
    await delay(waitMs);
  }
}

async function captureVideoFrames({
  page,
  tempDirectory,
  timeline,
  includeFragments,
  waitMs,
}) {
  const frames = [];
  let frameCounter = 0;

  for (let slideIndex = 0; slideIndex < timeline.length; slideIndex += 1) {
    const entry = timeline[slideIndex];

    await page.evaluate((h) => {
      window.Reveal.slide(h, 0, -1);
    }, slideIndex);
    await page.waitForFunction(
      (expectedIndex) => window.Reveal.getIndices().h === expectedIndex,
      {},
      slideIndex,
    );
    await waitForPaintAndDelay(page, waitMs);

    const stepPaths = [];
    const captureStep = async () => {
      frameCounter += 1;
      const framePath = join(
        tempDirectory,
        `frame-${String(frameCounter).padStart(4, "0")}.png`,
      );
      await page.screenshot({ path: framePath, type: "png" });
      stepPaths.push(framePath);
    };

    await captureStep();

    if (includeFragments) {
      const maxSteps = Math.max(entry.expectedSteps + 10, 100);
      for (let step = 0; step < maxSteps; step += 1) {
        const advanced = await page.evaluate(() => {
          const available = window.Reveal.availableFragments();
          if (!available || !available.next) {
            return false;
          }
          return Boolean(window.Reveal.nextFragment());
        });

        if (!advanced) {
          break;
        }

        await waitForPaintAndDelay(page, waitMs);
        await captureStep();
      }

      const remainingNext = await page.evaluate(() =>
        Boolean(window.Reveal.availableFragments()?.next),
      );
      if (remainingNext) {
        throw new Error(
          `Slide ${slideIndex + 1} still has uncaptured fragments after ${maxSteps} steps; aborting video capture.`,
        );
      }
    }

    for (let stepIndex = 0; stepIndex < stepPaths.length; stepIndex += 1) {
      const isLastStep = stepIndex === stepPaths.length - 1;
      frames.push({
        path: stepPaths[stepIndex],
        duration: isLastStep
          ? entry.slideDurationSec
          : entry.fragmentDurationSec,
        slideIndex,
        stepIndex,
        isSlideBoundary: slideIndex > 0 && stepIndex === 0,
      });
    }
  }

  return frames;
}

async function waitForPaintAndDelay(page, waitMs) {
  await page.evaluate(
    () =>
      new Promise((resolveFrame) =>
        requestAnimationFrame(() => requestAnimationFrame(resolveFrame)),
      ),
  );
  if (waitMs > 0) {
    await delay(waitMs);
  }
}

function buildCodecArgs(format, fps, outputPath) {
  const colorArgs = [
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
  ];

  if (format === "webm") {
    return [
      "-c:v",
      "libvpx-vp9",
      "-pix_fmt",
      "yuv420p",
      ...colorArgs,
      "-b:v",
      "0",
      "-crf",
      "32",
      "-deadline",
      "good",
      "-cpu-used",
      "4",
      "-row-mt",
      "1",
      "-f",
      "webm",
      "-r",
      String(fps),
      "-y",
      outputPath,
    ];
  }

  return [
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    ...colorArgs,
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    "-r",
    String(fps),
    "-y",
    outputPath,
  ];
}

async function runFfmpeg(ffmpegPath, args, format) {
  try {
    await execFileAsync(ffmpegPath, args, {
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (error) {
    const stderrTail = String(error.stderr || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-15)
      .join("\n");
    const detail = stderrTail ? `:\n${stderrTail}` : `: ${error.message}`;
    throw new Error(
      `FFmpeg failed (code ${error.code ?? "unknown"}) while exporting ${format.toUpperCase()}${detail}`,
    );
  }
}

function countFragmentSteps(slide) {
  const explicitIndices = new Set();
  let unindexedCount = 0;

  const visitAnimation = (animation) => {
    if (!animation || !animation.fragment || animation.type === "none") {
      return;
    }

    if (
      typeof animation.index === "number" &&
      Number.isInteger(animation.index) &&
      animation.index >= 0
    ) {
      explicitIndices.add(animation.index);
    } else {
      unindexedCount += 1;
    }
  };

  const visitBulletItems = (items = []) => {
    for (const item of items) {
      if (item && typeof item === "object") {
        visitAnimation(item.animation);
        if (Array.isArray(item.children) && item.children.length > 0) {
          visitBulletItems(item.children);
        }
      }
    }
  };

  for (const element of slide?.elements || []) {
    visitAnimation(element?.animation);
    if (element?.type === "bullets" && Array.isArray(element.items)) {
      visitBulletItems(element.items);
    }
  }

  return explicitIndices.size + unindexedCount;
}

function escapeConcatPath(filePath) {
  const normalized = String(filePath);
  if (/[\r\n\0]/.test(normalized)) {
    throw new Error(
      "Frame path cannot contain newline or NUL characters in FFmpeg concat manifest",
    );
  }
  return normalized.replace(/'/g, "'\\''");
}

function formatSeconds(value) {
  return Number(value.toFixed(6)).toString();
}

async function closeQuietly(handle, label) {
  if (!handle || typeof handle.close !== "function") {
    return;
  }
  try {
    await handle.close();
  } catch (error) {
    console.warn(`${label} cleanup failed: ${error.message}`);
  }
}

function delay(waitMs) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, waitMs));
}
