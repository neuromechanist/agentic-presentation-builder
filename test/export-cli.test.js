import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";
import {
  formatExportCliUsage,
  inferExportFormat,
  parseExportCliArgs,
  resolveDefaultOutputPath,
} from "../src/utils/export-cli.js";
import { resolveFfmpegExecutablePath } from "../src/utils/ffmpeg.js";
import { parseDeckArchive } from "../src/utils/local-deck.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const APB_BIN = resolve(REPO_ROOT, "bin/apb.js");

test("parseExportCliArgs infers pdf output when format is omitted", () => {
  const args = parseExportCliArgs(["examples/hello-world.json"]);

  assert.equal(args.format, "pdf");
  assert.match(args.outputPath, /hello-world\.pdf$/);
});

test("parseExportCliArgs derives format from explicit output extension", () => {
  const args = parseExportCliArgs([
    "examples/hello-world.json",
    "--output",
    "dist/custom-deck.pptx",
  ]);

  assert.equal(args.format, "pptx");
  assert.match(args.outputPath, /dist\/custom-deck\.pptx$/);
});

test("inferExportFormat only accepts supported extensions", () => {
  assert.equal(inferExportFormat("/tmp/deck.pdf"), "pdf");
  assert.equal(inferExportFormat("/tmp/deck.pptx"), "pptx");
  assert.equal(inferExportFormat("/tmp/deck.html"), "html");
  assert.equal(inferExportFormat("/tmp/deck.mp4"), "mp4");
  assert.equal(inferExportFormat("/tmp/deck.webm"), "webm");
  assert.equal(inferExportFormat("/tmp/deck.zip"), "zip");
  assert.equal(inferExportFormat("/tmp/deck.apb"), "apb");
  assert.equal(inferExportFormat("/tmp/deck.odp"), null);
});

test("parseExportCliArgs accepts --format html and defaults output to .html", () => {
  const args = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "html",
  ]);

  assert.equal(args.format, "html");
  assert.match(args.outputPath, /hello-world\.html$/);
});

test("parseExportCliArgs infers html format from --output deck.html", () => {
  const args = parseExportCliArgs([
    "examples/hello-world.json",
    "--output",
    "dist/deck.html",
  ]);

  assert.equal(args.format, "html");
  assert.match(args.outputPath, /dist\/deck\.html$/);
});

test("formatExportCliUsage documents html format", () => {
  const usage = formatExportCliUsage();
  assert.match(usage, /--format pdf\|pptx\|html/);
  assert.match(usage, /--format html/);
});

test("resolveDefaultOutputPath keeps the deck next to the source json", () => {
  assert.equal(
    resolveDefaultOutputPath("/tmp/slides/demo.json", "pptx"),
    "/tmp/slides/demo.pptx",
  );
});

test("parseExportCliArgs defaults pptxMode to native", () => {
  const args = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "pptx",
  ]);
  assert.equal(args.pptxMode, "native");
});

test("parseExportCliArgs accepts --pptx-mode=image", () => {
  const args = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "pptx",
    "--pptx-mode=image",
  ]);
  assert.equal(args.pptxMode, "image");
});

test("parseExportCliArgs rejects invalid pptx-mode", () => {
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--pptx-mode", "bad"]),
    /Unsupported --pptx-mode/,
  );
});

test("parseExportCliArgs rejects unsupported format", () => {
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--format", "odp"]),
    /Unsupported export format/,
  );
});

test("parseExportCliArgs rejects invalid port", () => {
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--port", "abc"]),
    /Invalid port/,
  );
});

test("parseExportCliArgs rejects unknown option", () => {
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--verbose"]),
    /Unknown option/,
  );
});

test("parseExportCliArgs returns help flag", () => {
  const args = parseExportCliArgs(["--help"]);
  assert.equal(args.help, true);
});

test("apb export CLI writes standalone HTML from --output deck.html and exits 0", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-export-cli-html-"));
  const outputPath = join(tempDir, "deck.html");

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        APB_BIN,
        "export",
        resolve(REPO_ROOT, "examples/hello-world.json"),
        "--output",
        outputPath,
      ],
      { cwd: REPO_ROOT },
    );

    assert.match(stdout, /Exported HTML:/);
    const html = await readFile(outputPath, "utf-8");
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /id="apb-deck-data"/);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("apb export CLI exits 1 with validation errors on invalid deck JSON", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-export-cli-invalid-"));
  const invalidDeckPath = join(tempDir, "invalid.json");
  const outputPath = join(tempDir, "invalid.html");

  try {
    await writeFile(invalidDeckPath, JSON.stringify({ notAPresentation: true }));

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [APB_BIN, "export", invalidDeckPath, "--output", outputPath],
          { cwd: REPO_ROOT },
        ),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Presentation validation failed/);
        assert.match(error.stderr, /Missing required field/);
        return true;
      },
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("parseExportCliArgs accepts mp4, webm, zip, and apb formats and video flags", () => {
  const mp4Args = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "mp4",
    "--fps",
    "24",
    "--slide-duration",
    "3.5",
    "--fragment-duration",
    "1.25",
    "--transition-duration",
    "0.5",
    "--no-fragments",
    "--width",
    "1280",
    "--height",
    "720",
    "--ffmpeg-path",
    "/opt/homebrew/bin/ffmpeg",
  ]);

  assert.equal(mp4Args.format, "mp4");
  assert.match(mp4Args.outputPath, /hello-world\.mp4$/);
  assert.equal(mp4Args.fps, 24);
  assert.equal(mp4Args.slideDuration, 3.5);
  assert.equal(mp4Args.fragmentDuration, 1.25);
  assert.equal(mp4Args.transitionDuration, 0.5);
  assert.equal(mp4Args.includeFragments, false);
  assert.equal(mp4Args.width, 1280);
  assert.equal(mp4Args.height, 720);
  assert.equal(mp4Args.ffmpegPath, "/opt/homebrew/bin/ffmpeg");

  const webmArgs = parseExportCliArgs([
    "examples/hello-world.json",
    "--format=webm",
    "--fps=15",
    "--slide-duration=2",
    "--fragment-duration=0.75",
    "--transition-duration=0",
    "--width=640",
    "--height=360",
  ]);
  assert.equal(webmArgs.format, "webm");
  assert.match(webmArgs.outputPath, /hello-world\.webm$/);
  assert.equal(webmArgs.fps, 15);
  assert.equal(webmArgs.slideDuration, 2);
  assert.equal(webmArgs.fragmentDuration, 0.75);
  assert.equal(webmArgs.transitionDuration, 0);
  assert.equal(webmArgs.includeFragments, true);
  assert.equal(webmArgs.width, 640);
  assert.equal(webmArgs.height, 360);

  const zipArgs = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "zip",
  ]);
  assert.equal(zipArgs.format, "zip");
  assert.match(zipArgs.outputPath, /hello-world\.zip$/);

  const apbArgs = parseExportCliArgs([
    "examples/hello-world.json",
    "--format",
    "apb",
  ]);
  assert.equal(apbArgs.format, "apb");
  assert.match(apbArgs.outputPath, /hello-world\.apb$/);
});

test("parseExportCliArgs rejects invalid video numbers and dimensions", () => {
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--fps", "0"]),
    /Invalid --fps/,
  );
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--fps", "-15"]),
    /Invalid --fps/,
  );
  assert.throws(
    () =>
      parseExportCliArgs([
        "examples/hello-world.json",
        "--slide-duration",
        "-2",
      ]),
    /Invalid --slide-duration/,
  );
  assert.throws(
    () =>
      parseExportCliArgs([
        "examples/hello-world.json",
        "--slide-duration",
        "0",
      ]),
    /Invalid --slide-duration/,
  );
  assert.throws(
    () =>
      parseExportCliArgs([
        "examples/hello-world.json",
        "--fragment-duration",
        "-1",
      ]),
    /Invalid --fragment-duration/,
  );
  assert.throws(
    () =>
      parseExportCliArgs([
        "examples/hello-world.json",
        "--transition-duration",
        "-0.2",
      ]),
    /Invalid --transition-duration/,
  );
  assert.throws(
    () => parseExportCliArgs(["examples/hello-world.json", "--width", "0"]),
    /Invalid --width/,
  );
  assert.throws(
    () =>
      parseExportCliArgs(["examples/hello-world.json", "--height", "360px"]),
    /Invalid --height/,
  );
});

test("formatExportCliUsage documents mp4, webm, zip, and apb formats", () => {
  const usage = formatExportCliUsage();
  assert.match(usage, /mp4\|webm\|zip\|apb/);
  assert.match(usage, /--fps/);
  assert.match(usage, /--slide-duration/);
  assert.match(usage, /--no-fragments/);
  assert.match(usage, /--ffmpeg-path/);
});

test("apb export CLI writes a zip archive via --format zip and exits 0", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-export-cli-zip-"));
  const outputPath = join(tempDir, "hello-world.zip");

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        APB_BIN,
        "export",
        resolve(REPO_ROOT, "examples/hello-world.json"),
        "--format",
        "zip",
        "--output",
        outputPath,
      ],
      { cwd: REPO_ROOT },
    );

    assert.match(stdout, /Exported ZIP:/);
    const bytes = await readFile(outputPath);
    const parsedArchive = await parseDeckArchive(bytes);
    assert.ok(parsedArchive.entryJsonPath);
    const entryFile = parsedArchive.filesByPath.get(
      parsedArchive.entryJsonPath,
    );
    const deckJson = JSON.parse(await entryFile.text());
    assert.equal(deckJson.presentation.metadata.title, "Hello World");
    assert.equal(deckJson.presentation.slides.length, 3);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

function hasLocalChromeAndFfmpeg() {
  try {
    resolveChromeExecutablePath();
    resolveFfmpegExecutablePath();
    return true;
  } catch {
    return false;
  }
}

test(
  "apb export CLI writes MP4 video via --format mp4 and exits 0",
  {
    skip: hasLocalChromeAndFfmpeg()
      ? false
      : "Requires local Chrome and FFmpeg",
  },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-export-cli-mp4-"));
    const outputPath = join(tempDir, "hello-world.mp4");

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          APB_BIN,
          "export",
          resolve(REPO_ROOT, "examples/hello-world.json"),
          "--format",
          "mp4",
          "--width",
          "640",
          "--height",
          "360",
          "--fps",
          "15",
          "--slide-duration",
          "1",
          "--transition-duration",
          "0.2",
          "--wait",
          "100",
          "--output",
          outputPath,
        ],
        { cwd: REPO_ROOT },
      );

      assert.match(stdout, /Exported MP4:/);
      const outputStat = await stat(outputPath);
      assert.ok(
        outputStat.size > 5 * 1024,
        `Expected MP4 size > 5KB, got ${outputStat.size}`,
      );
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  },
);
