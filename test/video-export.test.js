import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  exportPresentationToHtml,
  exportPresentationToVideo,
  packPresentation,
} from "../src/index.js";
import { parsePresentation } from "../src/parser/index.js";
import { validatePresentation } from "../src/validator/index.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";
import {
  DEFAULT_FFMPEG_PATHS,
  resolveFfmpegExecutablePath,
} from "../src/utils/ffmpeg.js";
import {
  MAX_XFADE_FRAMES,
  buildConcatManifest,
  buildFfmpegArgs,
  buildVideoTimeline,
  normalizeVideoDimensions,
} from "../src/export/video.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HELLO_WORLD_PATH = resolve(REPO_ROOT, "examples/hello-world.json");

function detectLocalBinary(resolver) {
  try {
    return resolver();
  } catch {
    return null;
  }
}

async function probeVideoStream(filePath, ffmpegPath) {
  const siblingFfprobe = join(dirname(ffmpegPath), "ffprobe");
  const ffprobePath = existsSync(siblingFfprobe) ? siblingFfprobe : "ffprobe";

  try {
    const { stdout } = await execFileAsync(ffprobePath, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt,color_range,color_space,color_primaries,color_transfer,width,height:format=duration",
      "-of",
      "json",
      filePath,
    ]);
    const parsed = JSON.parse(stdout);
    const stream = parsed.streams?.[0] || {};
    const duration = Number.parseFloat(parsed.format?.duration);
    return {
      codec: stream.codec_name,
      pixFmt: stream.pix_fmt,
      colorRange: stream.color_range,
      colorSpace: stream.color_space,
      colorPrimaries: stream.color_primaries,
      colorTransfer: stream.color_transfer,
      width: stream.width,
      height: stream.height,
      duration,
    };
  } catch {
    // Fallback to parsing `ffmpeg -i` stderr when ffprobe is unavailable.
    let stderr = "";
    try {
      await execFileAsync(ffmpegPath, ["-i", filePath]);
    } catch (error) {
      stderr = String(error.stderr || "");
    }
    const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const duration = durationMatch
      ? Number(durationMatch[1]) * 3600 +
        Number(durationMatch[2]) * 60 +
        Number(durationMatch[3])
      : Number.NaN;
    const streamMatch = stderr.match(/Video:\s*([a-z0-9_]+)/i);
    return {
      codec: streamMatch ? streamMatch[1].toLowerCase() : null,
      pixFmt: stderr.includes("yuv420p") ? "yuv420p" : null,
      width: null,
      height: null,
      duration,
    };
  }
}

test("src/index.js re-exports exportPresentationToHtml, exportPresentationToVideo, and packPresentation", () => {
  assert.equal(typeof exportPresentationToHtml, "function");
  assert.equal(typeof exportPresentationToVideo, "function");
  assert.equal(typeof packPresentation, "function");
});

test("schema and parser accept optional per-slide duration and reject values below 0.5", () => {
  const validDeck = {
    presentation: {
      metadata: { title: "Timed Deck" },
      slides: [
        {
          id: "intro",
          duration: 2.5,
          elements: [{ type: "text", content: "# Hello" }],
        },
        {
          id: "default-timing",
          elements: [{ type: "text", content: "Default" }],
        },
      ],
    },
  };

  const validResult = validatePresentation(validDeck);
  assert.equal(validResult.valid, true);

  const parsed = parsePresentation(validDeck);
  assert.equal(parsed.slides[0].duration, 2.5);
  assert.equal(parsed.slides[1].duration, null);

  const invalidDeck = structuredClone(validDeck);
  invalidDeck.presentation.slides[0].duration = 0.2;
  const invalidResult = validatePresentation(invalidDeck);
  assert.equal(invalidResult.valid, false);
});

test("resolveFfmpegExecutablePath throws an actionable error for missing explicit path and nonexistent FFMPEG_PATH", () => {
  assert.ok(Array.isArray(DEFAULT_FFMPEG_PATHS));
  assert.throws(
    () => resolveFfmpegExecutablePath("/nonexistent/path/to/ffmpeg"),
    (error) => {
      assert.match(error.message, /--ffmpeg-path/);
      assert.match(error.message, /FFMPEG_PATH/);
      assert.match(error.message, /brew install ffmpeg/);
      return true;
    },
  );

  const previousEnv = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = "/nonexistent/env/path/to/ffmpeg";
  try {
    assert.throws(
      () => resolveFfmpegExecutablePath(),
      (error) => {
        assert.match(error.message, /FFMPEG_PATH/);
        assert.match(error.message, /--ffmpeg-path/);
        assert.match(error.message, /brew install ffmpeg/);
        return true;
      },
    );
  } finally {
    if (previousEnv === undefined) {
      delete process.env.FFMPEG_PATH;
    } else {
      process.env.FFMPEG_PATH = previousEnv;
    }
  }
});

test("normalizeVideoDimensions enforces even integer dimensions >= 2", () => {
  assert.deepEqual(normalizeVideoDimensions(1920, 1080), {
    width: 1920,
    height: 1080,
  });
  assert.deepEqual(normalizeVideoDimensions(641, 361), {
    width: 640,
    height: 360,
  });
  assert.deepEqual(normalizeVideoDimensions(1281.9, 721.4), {
    width: 1280,
    height: 720,
  });
  assert.deepEqual(normalizeVideoDimensions(1, 1), { width: 2, height: 2 });

  assert.throws(() => normalizeVideoDimensions(0, 720), /Invalid video width/);
  assert.throws(
    () => normalizeVideoDimensions(1280, -10),
    /Invalid video height/,
  );
});

test("buildVideoTimeline respects per-slide duration and fragment inclusion flag", () => {
  const deck = {
    presentation: {
      metadata: { title: "Fragment Timing Test" },
      slides: [
        {
          id: "slide-a",
          duration: 6,
          elements: [{ type: "text", content: "# Title" }],
        },
        {
          id: "slide-b",
          elements: [
            {
              type: "callout",
              content: "Step 1",
              animation: { fragment: true, type: "fade", index: 0 },
            },
            {
              type: "callout",
              content: "Step 1 sibling",
              animation: { fragment: true, type: "fade", index: 0 },
            },
            {
              type: "bullets",
              items: [
                { text: "Bullet 1", animation: { fragment: true, type: "fade" } },
                {
                  text: "Bullet 2",
                  animation: { fragment: true, type: "slide-up" },
                  children: [
                    {
                      text: "Sub-bullet",
                      animation: { fragment: true, type: "fade" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const withFragments = buildVideoTimeline(deck, {
    slideDuration: 4,
    fragmentDuration: 1.5,
    includeFragments: true,
  });

  assert.equal(withFragments.length, 2);
  assert.equal(withFragments[0].slideIndex, 0);
  assert.equal(withFragments[0].slideDurationSec, 6);
  assert.equal(withFragments[0].fragmentDurationSec, 1.5);
  assert.equal(withFragments[0].expectedSteps, 1);
  assert.equal(withFragments[0].isSlideBoundary, false);

  // Slide 1 has 1 explicit index group (index: 0) + 3 unindexed bullet fragments = 4 fragment steps -> 5 total steps
  assert.equal(withFragments[1].slideIndex, 1);
  assert.equal(withFragments[1].slideDurationSec, 4);
  assert.equal(withFragments[1].expectedSteps, 5);
  assert.equal(withFragments[1].isSlideBoundary, true);

  const collapsed = buildVideoTimeline(deck, {
    slideDuration: 4,
    fragmentDuration: 1.5,
    includeFragments: false,
  });
  assert.equal(collapsed[0].expectedSteps, 1);
  assert.equal(collapsed[1].expectedSteps, 1);
  assert.equal(collapsed[1].slideDurationSec, 4);
});

test("buildFfmpegArgs generates normalized monotonic xfade filter graphs for mp4 and webm", () => {
  const frames = [
    { path: "/tmp/f1.png", duration: 1.5, isSlideBoundary: false },
    { path: "/tmp/f2.png", duration: 3.0, isSlideBoundary: false },
    { path: "/tmp/f3.png", duration: 2.0, isSlideBoundary: true },
    { path: "/tmp/f4.png", duration: 1.0, isSlideBoundary: true },
    { path: "/tmp/f5.png", duration: 2.5, isSlideBoundary: true },
  ];

  const mp4Plan = buildFfmpegArgs({
    format: "mp4",
    frames,
    outputPath: "/tmp/out.mp4",
    fps: 30,
    transitionDuration: 0.4,
  });

  assert.equal(mp4Plan.mode, "xfade");
  assert.equal(mp4Plan.concatManifest, null);

  const filterIndex = mp4Plan.args.indexOf("-filter_complex");
  assert.notEqual(filterIndex, -1);
  const filterGraph = mp4Plan.args[filterIndex + 1];

  // Every input stream must be normalized with full BT.709 color conversion, fps, yuv420p, and AVTB
  for (let i = 0; i < frames.length; i += 1) {
    assert.ok(
      filterGraph.includes(
        `[${i}:v]fps=30,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709,settb=AVTB[v${i}]`,
      ),
      `Missing normalization for input ${i}`,
    );
  }

  // Intra-slide fragment step (frame 0 -> 1) uses concat, not xfade
  assert.match(filterGraph, /\[v0\]\[v1\]concat=n=2:v=1:a=0/);

  // Only slide boundaries (3 of them) emit xfade=transition=fade with exact durations and monotonic offsets
  const xfadeMatches = [
    ...filterGraph.matchAll(
      /xfade=transition=fade:duration=([0-9.]+):offset=([0-9.]+)/g,
    ),
  ];
  assert.equal(xfadeMatches.length, 3);

  const durations = xfadeMatches.map((m) => Number.parseFloat(m[1]));
  const offsets = xfadeMatches.map((m) => Number.parseFloat(m[2]));
  assert.deepEqual(durations, [0.4, 0.4, 0.4]);
  assert.deepEqual(offsets, [4.1, 5.7, 6.3]);

  // Codec, BT.709, and explicit container flags for MP4
  const joinedMp4 = mp4Plan.args.join(" ");
  assert.match(joinedMp4, /-c:v libx264/);
  assert.match(joinedMp4, /-pix_fmt yuv420p/);
  assert.match(
    joinedMp4,
    /-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv/,
  );
  assert.match(joinedMp4, /-movflags \+faststart/);
  assert.match(joinedMp4, /-f mp4/);
  assert.match(joinedMp4, /-r 30 -y \/tmp\/out\.mp4$/);

  // Codec, BT.709, and explicit container flags for WebM
  const webmPlan = buildFfmpegArgs({
    format: "webm",
    frames,
    outputPath: "/tmp/out.webm",
    fps: 24,
    transitionDuration: 0.4,
  });
  assert.equal(webmPlan.mode, "xfade");
  const joinedWebm = webmPlan.args.join(" ");
  assert.match(joinedWebm, /-c:v libvpx-vp9/);
  assert.match(joinedWebm, /-pix_fmt yuv420p/);
  assert.match(
    joinedWebm,
    /-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv/,
  );
  assert.match(joinedWebm, /-b:v 0 -crf 32/);
  assert.match(joinedWebm, /-deadline good -cpu-used 4 -row-mt 1/);
  assert.match(joinedWebm, /-f webm/);
  assert.match(joinedWebm, /-r 24 -y \/tmp\/out\.webm$/);
});

test("buildFfmpegArgs clamps transition duration on short slides, enforces 40 vs 41 frame threshold, and validates manifest paths", async () => {
  // Transition clamping: 0.5s slides with 0.4s transition -> duration 0.225, offset 0.275
  const shortSlidePlan = buildFfmpegArgs({
    format: "mp4",
    frames: [
      { path: "/tmp/short1.png", duration: 0.5, isSlideBoundary: false },
      { path: "/tmp/short2.png", duration: 0.5, isSlideBoundary: true },
    ],
    outputPath: "/tmp/short.mp4",
    fps: 30,
    transitionDuration: 0.4,
  });
  assert.equal(shortSlidePlan.mode, "xfade");
  const shortFilter =
    shortSlidePlan.args[shortSlidePlan.args.indexOf("-filter_complex") + 1];
  assert.match(
    shortFilter,
    /xfade=transition=fade:duration=0\.225:offset=0\.275/,
  );

  // Exact boundary threshold: 40 frames stays xfade, 41 frames falls back to concat
  const makeFrames = (count) =>
    Array.from({ length: count }, (_, i) => ({
      path: `/tmp/frame-${i}.png`,
      duration: 2,
      isSlideBoundary: i > 0,
    }));

  const atThreshold = buildFfmpegArgs({
    format: "mp4",
    frames: makeFrames(MAX_XFADE_FRAMES),
    outputPath: "/tmp/at-40.mp4",
    fps: 30,
    transitionDuration: 0.4,
  });
  assert.equal(atThreshold.mode, "xfade");
  assert.equal(atThreshold.fallbackReason, null);

  const aboveThreshold = buildFfmpegArgs({
    format: "mp4",
    frames: makeFrames(MAX_XFADE_FRAMES + 1),
    outputPath: "/tmp/at-41.mp4",
    fps: 30,
    transitionDuration: 0.4,
  });
  assert.equal(aboveThreshold.mode, "concat");
  assert.match(aboveThreshold.fallbackReason, /41 frames/);
  assert.ok(
    aboveThreshold.args.includes(
      "fps=30,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709",
    ),
  );

  // Newline and NUL rejection in buildConcatManifest
  assert.throws(
    () => buildConcatManifest([{ path: "/tmp/bad\nframe.png", duration: 1 }]),
    /newline or NUL/,
  );
  assert.throws(
    () => buildConcatManifest([{ path: "/tmp/bad\rframe.png", duration: 1 }]),
    /newline or NUL/,
  );
  assert.throws(
    () => buildConcatManifest([{ path: "/tmp/bad\0frame.png", duration: 1 }]),
    /newline or NUL/,
  );

  // Conflicting extension check rejects before launching Chrome
  await assert.rejects(
    () =>
      exportPresentationToVideo({
        presentationPath: HELLO_WORLD_PATH,
        outputPath: "/tmp/conflict.webm",
        format: "mp4",
      }),
    /conflicts with --format mp4/,
  );
  await assert.rejects(
    () =>
      exportPresentationToVideo({
        presentationPath: HELLO_WORLD_PATH,
        outputPath: "/tmp/conflict.mp4",
        format: "webm",
      }),
    /conflicts with --format webm/,
  );
});

test("buildFfmpegArgs falls back cleanly to concat demuxer on transitionDuration=0, single frame, or > 40 frames", () => {
  const twoFrames = [
    { path: "/tmp/s1.png", duration: 2, isSlideBoundary: false },
    { path: "/tmp/s2.png", duration: 3, isSlideBoundary: true },
  ];

  const noTransition = buildFfmpegArgs({
    format: "mp4",
    frames: twoFrames,
    outputPath: "/tmp/no-xfade.mp4",
    fps: 30,
    transitionDuration: 0,
    concatManifestPath: "/tmp/concat.txt",
  });
  assert.equal(noTransition.mode, "concat");
  assert.equal(noTransition.fallbackReason, null);
  assert.ok(noTransition.args.includes("concat"));
  assert.ok(noTransition.args.includes("/tmp/concat.txt"));
  assert.ok(!noTransition.args.includes("-filter_complex"));
  assert.match(noTransition.concatManifest, /^ffconcat version 1\.0/m);

  // Manifest repeats the final frame as required by FFmpeg concat demuxer
  const manifestLines = buildConcatManifest(twoFrames).trim().split("\n");
  assert.equal(manifestLines[manifestLines.length - 1], "file '/tmp/s2.png'");

  const singleFrame = buildFfmpegArgs({
    format: "webm",
    frames: [twoFrames[0]],
    outputPath: "/tmp/single.webm",
    fps: 15,
    transitionDuration: 0.4,
  });
  assert.equal(singleFrame.mode, "concat");

  const largeDeckFrames = Array.from({ length: MAX_XFADE_FRAMES + 5 }, (_, i) => ({
    path: `/tmp/frame-${i}.png`,
    duration: 2,
    isSlideBoundary: i > 0,
  }));
  const largePlan = buildFfmpegArgs({
    format: "mp4",
    frames: largeDeckFrames,
    outputPath: "/tmp/large.mp4",
    fps: 30,
    transitionDuration: 0.4,
  });
  assert.equal(largePlan.mode, "concat");
  assert.match(largePlan.fallbackReason, /45 frames/);
  assert.ok(!largePlan.args.includes("-filter_complex"));
});

const localChrome = detectLocalBinary(resolveChromeExecutablePath);
const localFfmpeg = detectLocalBinary(resolveFfmpegExecutablePath);
const skipIntegration =
  !localChrome || !localFfmpeg
    ? `Requires Chrome and FFmpeg (chrome=${Boolean(localChrome)}, ffmpeg=${Boolean(localFfmpeg)})`
    : false;

test(
  "integration: exports examples/hello-world.json to playable MP4 (h264) and WebM (vp9)",
  { skip: skipIntegration },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-video-integration-"));
    const mp4Path = join(tempDir, "hello-world.mp4");
    const webmPath = join(tempDir, "hello-world.webm");

    try {
      const mp4Result = await exportPresentationToVideo({
        presentationPath: HELLO_WORLD_PATH,
        outputPath: mp4Path,
        format: "mp4",
        slideDuration: 1,
        transitionDuration: 0.2,
        fps: 15,
        width: 640,
        height: 360,
        waitMs: 100,
        port: 0,
      });

      assert.equal(mp4Result.format, "mp4");
      assert.equal(mp4Result.mode, "xfade");
      assert.equal(mp4Result.frameCount, 3);
      assert.deepEqual(mp4Result.dimensions, { width: 640, height: 360 });

      const mp4Stat = await stat(mp4Path);
      assert.ok(
        mp4Stat.size > 5 * 1024,
        `Expected MP4 size > 5KB, got ${mp4Stat.size}`,
      );

      const mp4Probe = await probeVideoStream(mp4Path, localFfmpeg);
      assert.equal(mp4Probe.codec, "h264");
      assert.equal(mp4Probe.pixFmt, "yuv420p");
      assert.equal(mp4Probe.colorRange, "tv");
      assert.equal(mp4Probe.colorSpace, "bt709");
      assert.equal(mp4Probe.colorPrimaries, "bt709");
      assert.equal(mp4Probe.colorTransfer, "bt709");
      assert.equal(mp4Probe.width, 640);
      assert.equal(mp4Probe.height, 360);
      assert.ok(
        Math.abs(mp4Probe.duration - 2.6) < 0.2,
        `Expected MP4 duration near 2.6s, got ${mp4Probe.duration}`,
      );

      const webmResult = await exportPresentationToVideo({
        presentationPath: HELLO_WORLD_PATH,
        outputPath: webmPath,
        format: "webm",
        slideDuration: 1,
        transitionDuration: 0.2,
        fps: 15,
        width: 640,
        height: 360,
        waitMs: 100,
        port: 0,
      });

      assert.equal(webmResult.format, "webm");
      assert.equal(webmResult.mode, "xfade");

      const webmStat = await stat(webmPath);
      assert.ok(
        webmStat.size > 5 * 1024,
        `Expected WebM size > 5KB, got ${webmStat.size}`,
      );

      const webmProbe = await probeVideoStream(webmPath, localFfmpeg);
      assert.equal(webmProbe.codec, "vp9");
      assert.equal(webmProbe.pixFmt, "yuv420p");
      assert.equal(webmProbe.colorRange, "tv");
      assert.equal(webmProbe.colorSpace, "bt709");
      assert.equal(webmProbe.colorPrimaries, "bt709");
      assert.equal(webmProbe.colorTransfer, "bt709");
      assert.equal(webmProbe.width, 640);
      assert.equal(webmProbe.height, 360);
      assert.ok(
        Math.abs(webmProbe.duration - 2.6) < 0.2,
        `Expected WebM duration near 2.6s, got ${webmProbe.duration}`,
      );
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  },
);

test(
  "integration: captures fragments step-by-step and respects per-slide duration overrides",
  { skip: skipIntegration },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-video-fragments-"));
    const deckPath = join(tempDir, "fragment-deck.json");
    const withFragPath = join(tempDir, "with-fragments.mp4");
    const noFragPath = join(tempDir, "no-fragments.mp4");

    const deck = {
      presentation: {
        metadata: { title: "Fragment Video Test", aspectRatio: "16:9" },
        slides: [
          {
            id: "s1",
            duration: 1.5,
            elements: [
              { type: "text", content: "# Slide 1" },
              {
                type: "callout",
                content: "Fragment A",
                animation: { fragment: true, type: "fade" },
              },
              {
                type: "callout",
                content: "Fragment B",
                animation: { fragment: true, type: "fade" },
              },
            ],
          },
          {
            id: "s2",
            duration: 1.0,
            elements: [{ type: "text", content: "## Slide 2" }],
          },
        ],
      },
    };

    try {
      await writeFile(deckPath, JSON.stringify(deck, null, 2));

      const withFrag = await exportPresentationToVideo({
        presentationPath: deckPath,
        outputPath: withFragPath,
        format: "mp4",
        slideDuration: 4,
        fragmentDuration: 0.8,
        transitionDuration: 0.2,
        includeFragments: true,
        fps: 15,
        width: 640,
        height: 360,
        waitMs: 50,
        port: 0,
      });

      // Slide 1: initial + 2 fragments = 3 frames; Slide 2: 1 frame => 4 frames total
      assert.equal(withFrag.frameCount, 4);
      const withFragProbe = await probeVideoStream(withFragPath, localFfmpeg);
      assert.equal(withFragProbe.codec, "h264");
      // Expected total ~ 0.8 + 0.8 + 1.5 + 1.0 - 0.2 = 3.9s
      assert.ok(
        withFragProbe.duration > 3.2 && withFragProbe.duration < 4.6,
        `Unexpected fragmented video duration: ${withFragProbe.duration}`,
      );

      // Extract raw RGB24 stills at early (two samples from step 0), middle (step 1), and late (step 2)
      // timestamps and verify pixel-level changes strictly exceed intra-step compression noise.
      const extractRgbFrame = async (seconds, name) => {
        const rawPath = join(tempDir, name);
        await execFileAsync(localFfmpeg, [
          "-ss",
          String(seconds),
          "-i",
          withFragPath,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-y",
          rawPath,
        ]);
        return readFile(rawPath);
      };
      const measureRgbDiff = (bufA, bufB) => {
        assert.equal(bufA.length, 640 * 360 * 3);
        assert.equal(bufB.length, 640 * 360 * 3);
        let changedPixels = 0;
        let totalAbsDiff = 0;
        for (let offset = 0; offset < bufA.length; offset += 3) {
          const dr = Math.abs(bufA[offset] - bufB[offset]);
          const dg = Math.abs(bufA[offset + 1] - bufB[offset + 1]);
          const db = Math.abs(bufA[offset + 2] - bufB[offset + 2]);
          totalAbsDiff += dr + dg + db;
          if (Math.max(dr, dg, db) > 8) {
            changedPixels += 1;
          }
        }
        return {
          changedPixels,
          meanAbsDiff: totalAbsDiff / bufA.length,
        };
      };

      const [earlyA, earlyB, middleFrame, lateFrame] = await Promise.all([
        extractRgbFrame(0.2, "early-a.rgb"),
        extractRgbFrame(0.5, "early-b.rgb"),
        extractRgbFrame(1.2, "middle.rgb"),
        extractRgbFrame(2.2, "late.rgb"),
      ]);
      const sameStepDiff = measureRgbDiff(earlyA, earlyB);
      const step0ToStep1 = measureRgbDiff(earlyA, middleFrame);
      const step1ToStep2 = measureRgbDiff(middleFrame, lateFrame);
      const step0ToStep2 = measureRgbDiff(earlyA, lateFrame);

      assert.ok(
        step0ToStep1.changedPixels > sameStepDiff.changedPixels + 500 &&
          step0ToStep1.meanAbsDiff > sameStepDiff.meanAbsDiff + 0.25,
        `Expected fragment A reveal pixel diff (${JSON.stringify(step0ToStep1)}) to exceed same-step baseline (${JSON.stringify(sameStepDiff)})`,
      );
      assert.ok(
        step1ToStep2.changedPixels > sameStepDiff.changedPixels + 500 &&
          step1ToStep2.meanAbsDiff > sameStepDiff.meanAbsDiff + 0.25,
        `Expected fragment B reveal pixel diff (${JSON.stringify(step1ToStep2)}) to exceed same-step baseline (${JSON.stringify(sameStepDiff)})`,
      );
      assert.ok(
        step0ToStep2.changedPixels > step0ToStep1.changedPixels,
        `Expected cumulative fragment diff (${step0ToStep2.changedPixels}) to exceed single-fragment diff (${step0ToStep1.changedPixels})`,
      );

      const noFrag = await exportPresentationToVideo({
        presentationPath: deckPath,
        outputPath: noFragPath,
        format: "mp4",
        slideDuration: 4,
        fragmentDuration: 0.8,
        transitionDuration: 0,
        includeFragments: false,
        fps: 15,
        width: 640,
        height: 360,
        waitMs: 50,
        port: 0,
      });

      assert.equal(noFrag.mode, "concat");
      assert.equal(noFrag.frameCount, 2);
      const noFragProbe = await probeVideoStream(noFragPath, localFfmpeg);
      assert.equal(noFragProbe.codec, "h264");
      // Expected total ~ 1.5 + 1.0 = 2.5s (no crossfade overlap in concat mode)
      assert.ok(
        noFragProbe.duration > 2.0 && noFragProbe.duration < 3.0,
        `Unexpected non-fragmented video duration: ${noFragProbe.duration}`,
      );
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  },
);
