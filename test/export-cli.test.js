import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  formatExportCliUsage,
  inferExportFormat,
  parseExportCliArgs,
  resolveDefaultOutputPath,
} from "../src/utils/export-cli.js";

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
