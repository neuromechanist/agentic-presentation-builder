import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import JSZip from "jszip";
import {
  DEFAULT_ARCHIVE_MAX_BYTES,
  DEFAULT_ARCHIVE_MAX_FILES,
  createDeckArchiveBuffer,
} from "../src/utils/deck-archive.js";
import { packPresentation } from "../src/export/pack.js";
import {
  DEFAULT_ARCHIVE_MAX_BYTES as LOCAL_MAX_BYTES,
  DEFAULT_ARCHIVE_MAX_FILES as LOCAL_MAX_FILES,
  parseDeckArchive,
  rewriteImportedPresentationAssetPaths,
} from "../src/utils/local-deck.js";

const testFilePath = fileURLToPath(import.meta.url);
const repoRoot = dirname(dirname(testFilePath));
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "apb-pack-test-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("src/utils/deck-archive.js and src/utils/local-deck.js contain zero node: imports", () => {
  for (const relPath of [
    "src/utils/deck-archive.js",
    "src/utils/local-deck.js",
  ]) {
    const source = readFileSync(resolve(repoRoot, relPath), "utf-8");
    assert.doesNotMatch(
      source,
      /from\s+['"]node:|import\s*\(\s*['"]node:/,
      `${relPath} must stay browser-safe with zero node: imports`,
    );
  }
});

test("packPresentation round-trips examples/image-demo.json through parseDeckArchive and rewrites every asset", async () => {
  await withTempDir(async (dir) => {
    const outputPath = join(dir, "image-demo.apb");
    const packed = await packPresentation({
      presentationPath: resolve(repoRoot, "examples/image-demo.json"),
      outputPath,
    });

    assert.equal(packed.outputPath, outputPath);
    assert.equal(packed.assetCount, 3);
    assert.deepEqual(packed.missingAssets, []);
    assert.equal(packed.manifest.schemaVersion, 1);
    assert.equal(packed.manifest.entry, "presentation.json");
    assert.equal(packed.manifest.assets.length, 3);
    assert.ok(statSync(outputPath).size > 0);

    const archiveBytes = readFileSync(outputPath);
    const parsed = await parseDeckArchive(archiveBytes);

    assert.deepEqual(parsed.jsonFiles, ["presentation.json"]);
    assert.equal(parsed.entryJsonPath, "presentation.json");
    assert.equal(parsed.manifest.schemaVersion, 1);
    assert.equal(parsed.manifest.entry, "presentation.json");

    const jsonText = await parsed.filesByPath.get(parsed.entryJsonPath).text();
    const deck = JSON.parse(jsonText);

    // Compare unpacked asset bytes against source files in examples/assets/
    const sourceBytesByBasename = new Map(
      ["sample-1.jpg", "sample-2.jpg", "sample-3.jpg"].map((name) => [
        name,
        new Uint8Array(readFileSync(resolve(repoRoot, "examples/assets", name))),
      ]),
    );
    for (const [name, expectedBytes] of sourceBytesByBasename) {
      const unpackedFile = parsed.filesByPath.get(`assets/${name}`);
      assert.ok(unpackedFile, `Expected assets/${name} in unpacked archive`);
      const actualBytes = new Uint8Array(await unpackedFile.arrayBuffer());
      assert.deepEqual(actualBytes, expectedBytes);
    }

    const rewritten = rewriteImportedPresentationAssetPaths(deck, {
      createObjectUrl(file) {
        return `blob:${file.name}`;
      },
      filesByPath: parsed.filesByPath,
      jsonRelativePath: parsed.entryJsonPath,
    });

    assert.equal(rewritten.unresolvedAssets.length, 0);
    assert.equal(rewritten.objectUrls.length, 3);

    const imageSrcs = [];
    for (const slide of rewritten.presentationData.presentation.slides) {
      for (const element of slide.elements || []) {
        if (element.type === "image") {
          imageSrcs.push(element.src);
        }
      }
    }
    assert.deepEqual(imageSrcs, [
      "blob:sample-1.jpg",
      "blob:sample-2.jpg",
      "blob:sample-1.jpg",
      "blob:sample-3.jpg",
      "blob:sample-2.jpg",
    ]);
  });
});

test("packPresentation packs branding logo, background image, deduplicates shared files, handles colliding basenames, and preserves remote/data/hex values", async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, "a"), { recursive: true });
    mkdirSync(join(dir, "b"), { recursive: true });

    const chartABytes = ONE_PIXEL_PNG;
    const chartBBytes = Buffer.concat([ONE_PIXEL_PNG, Buffer.from("alt")]);
    writeFileSync(join(dir, "a", "chart.png"), chartABytes);
    writeFileSync(join(dir, "b", "chart.png"), chartBBytes);
    writeFileSync(join(dir, "logo.png"), ONE_PIXEL_PNG);
    writeFileSync(join(dir, "bg.png"), ONE_PIXEL_PNG);

    const deck = {
      presentation: {
        metadata: {
          title: "Branded Archive Deck",
          theme: "default",
          branding: {
            logo: {
              src: "./logo.png",
              alt: "Brand logo",
            },
          },
        },
        slides: [
          {
            id: "s1",
            layout: "single-column",
            background: "./bg.png",
            elements: [
              { type: "image", src: "./a/chart.png", alt: "Chart A" },
              {
                type: "image",
                src: pathToFileURL(join(dir, "a", "chart.png")).href,
                alt: "Chart A via file URL",
              },
              { type: "image", src: "./b/chart.png", alt: "Chart B" },
              {
                type: "image",
                src: "https://example.com/remote.png",
                alt: "Remote",
              },
              {
                type: "image",
                src: "data:image/png;base64,AAAA",
                alt: "Inline data",
              },
            ],
          },
          {
            id: "s2",
            layout: "single-column",
            background: "#F8FAFC",
            elements: [{ type: "text", content: "Solid hex background" }],
          },
        ],
      },
    };

    const deckPath = join(dir, "deck.json");
    writeFileSync(deckPath, JSON.stringify(deck, null, 2));

    const packed = await packPresentation({ presentationPath: deckPath });
    assert.equal(packed.outputPath, join(dir, "deck.apb"));
    // logo.png, bg.png, a/chart.png (deduped with file://), b/chart.png -> 4 assets
    assert.equal(packed.assetCount, 4);
    assert.deepEqual(packed.missingAssets, []);

    const parsed = await parseDeckArchive(readFileSync(packed.outputPath));
    assert.equal(parsed.entryJsonPath, "presentation.json");
    assert.deepEqual(parsed.jsonFiles, ["presentation.json"]);

    const loadedDeck = JSON.parse(
      await parsed.filesByPath.get(parsed.entryJsonPath).text(),
    );
    assert.equal(
      loadedDeck.presentation.slides[0].elements[0].src,
      loadedDeck.presentation.slides[0].elements[1].src,
    );
    assert.notEqual(
      loadedDeck.presentation.slides[0].elements[0].src,
      loadedDeck.presentation.slides[0].elements[2].src,
    );
    assert.equal(
      loadedDeck.presentation.slides[0].elements[3].src,
      "https://example.com/remote.png",
    );
    assert.equal(
      loadedDeck.presentation.slides[0].elements[4].src,
      "data:image/png;base64,AAAA",
    );
    assert.equal(loadedDeck.presentation.slides[1].background, "#F8FAFC");

    const chartARef = loadedDeck.presentation.slides[0].elements[0].src.slice(2);
    const chartBRef = loadedDeck.presentation.slides[0].elements[2].src.slice(2);
    assert.deepEqual(
      new Uint8Array(await parsed.filesByPath.get(chartARef).arrayBuffer()),
      new Uint8Array(chartABytes),
    );
    assert.deepEqual(
      new Uint8Array(await parsed.filesByPath.get(chartBRef).arrayBuffer()),
      new Uint8Array(chartBBytes),
    );

    const rewritten = rewriteImportedPresentationAssetPaths(loadedDeck, {
      createObjectUrl(file) {
        return `blob:${file.name}`;
      },
      filesByPath: parsed.filesByPath,
      jsonRelativePath: parsed.entryJsonPath,
    });
    assert.equal(rewritten.unresolvedAssets.length, 0);
    assert.match(
      rewritten.presentationData.presentation.metadata.branding.logo.src,
      /^blob:logo\.png$/,
    );
    assert.match(
      rewritten.presentationData.presentation.slides[0].background,
      /^blob:bg\.png$/,
    );
  });
});

test("packPresentation warns non-fatally on missing assets and throws validationResult for invalid JSON", async () => {
  await withTempDir(async (dir) => {
    const missingAssetDeck = {
      presentation: {
        metadata: { title: "Missing Asset Deck", theme: "default" },
        slides: [
          {
            id: "s1",
            layout: "single-column",
            elements: [{ type: "image", src: "./does-not-exist.png" }],
          },
        ],
      },
    };
    const missingDeckPath = join(dir, "missing.json");
    writeFileSync(missingDeckPath, JSON.stringify(missingAssetDeck));

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    let packed;
    try {
      packed = await packPresentation({
        presentationPath: missingDeckPath,
        outputPath: join(dir, "missing.zip"),
      });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(packed.assetCount, 0);
    assert.equal(packed.missingAssets.length, 1);
    assert.equal(packed.missingAssets[0].assetPath, "./does-not-exist.png");
    assert.ok(warnings.some((line) => line.includes("./does-not-exist.png")));

    const invalidDeckPath = join(dir, "invalid.json");
    writeFileSync(invalidDeckPath, JSON.stringify({ presentation: {} }));
    await assert.rejects(
      () => packPresentation({ presentationPath: invalidDeckPath }),
      (error) => {
        assert.ok(error.validationResult);
        assert.equal(error.validationResult.valid, false);
        return true;
      },
    );
  });
});

test("createDeckArchiveBuffer works with browser Blob and Uint8Array inputs", async () => {
  const presentationData = {
    presentation: {
      metadata: { title: "Browser Archive", theme: "default" },
      slides: [
        {
          id: "s1",
          layout: "single-column",
          background: "linear-gradient(to right, #000, #fff)",
          elements: [
            { type: "image", src: "./assets/a.png" },
            { type: "image", src: "./assets/b.png" },
          ],
        },
      ],
    },
  };

  const filesByPath = new Map([
    ["assets/a.png", new Uint8Array(ONE_PIXEL_PNG)],
    ["assets/b.png", new Blob([ONE_PIXEL_PNG], { type: "image/png" })],
  ]);

  const result = await createDeckArchiveBuffer({
    presentationData,
    filesByPath,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  assert.ok(result.buffer instanceof Uint8Array);
  assert.equal(result.assetCount, 2);
  assert.deepEqual(result.missingAssets, []);
  assert.equal(result.manifest.createdAt, "2026-01-01T00:00:00.000Z");

  const parsed = await parseDeckArchive(
    new Blob([result.buffer], { type: "application/zip" }),
  );
  assert.equal(parsed.entryJsonPath, "presentation.json");
  assert.ok(parsed.filesByPath.has("assets/a.png"));
  assert.ok(parsed.filesByPath.has("assets/b.png"));
});

test("parseDeckArchive strips a single wrapper folder, ignores __MACOSX/.DS_Store/AppleDouble, and honors manifest.entry", async () => {
  const zip = new JSZip();
  zip.file(
    "my-talk/manifest.json",
    JSON.stringify({ schemaVersion: 1, entry: "deck.json", title: "My Talk" }),
  );
  zip.file("my-talk/deck.json", JSON.stringify({ presentation: { slides: [] } }));
  zip.file("my-talk/assets/chart.png", ONE_PIXEL_PNG);
  zip.file("__MACOSX/my-talk/._deck.json", "junk");
  zip.file("my-talk/.DS_Store", "junk");
  zip.file("my-talk/assets/._chart.png", "appledouble");

  const bytes = await zip.generateAsync({ type: "uint8array" });
  const parsed = await parseDeckArchive(bytes);

  assert.equal(parsed.entryJsonPath, "deck.json");
  assert.deepEqual(parsed.jsonFiles, ["deck.json"]);
  assert.ok(parsed.filesByPath.has("assets/chart.png"));
  assert.equal(parsed.filesByPath.has("my-talk/assets/chart.png"), false);
  assert.equal(parsed.filesByPath.has("my-talk/.DS_Store"), false);
  assert.equal(parsed.filesByPath.has(".DS_Store"), false);
  assert.equal(parsed.filesByPath.has("assets/._chart.png"), false);
});

test("parseDeckArchive rejects missing manifest.entry and handles manifest-only archives", async () => {
  const missingEntryZip = new JSZip();
  missingEntryZip.file(
    "manifest.json",
    JSON.stringify({ schemaVersion: 1, entry: "missing.json" }),
  );
  const missingBytes = await missingEntryZip.generateAsync({
    type: "uint8array",
  });
  await assert.rejects(
    () => parseDeckArchive(missingBytes),
    /Archive manifest entry not found: missing\.json/,
  );

  const manifestOnlyZip = new JSZip();
  manifestOnlyZip.file(
    "manifest.json",
    JSON.stringify({ schemaVersion: 1, title: "Empty" }),
  );
  const manifestOnlyBytes = await manifestOnlyZip.generateAsync({
    type: "uint8array",
  });
  const parsed = await parseDeckArchive(manifestOnlyBytes);
  assert.equal(parsed.entryJsonPath, null);
  assert.deepEqual(parsed.jsonFiles, []);
});

test("parseDeckArchive rejects unsafe archive entry paths even when JSZip normalizes entry names", async () => {
  const unsafePaths = [
    "../evil.txt",
    "assets/../../evil.txt",
    "x/../presentation.json",
    "/etc/passwd",
    "C:/windows/system32/evil.txt",
    "assets/bad\0name.png",
    "assets\\..\\evil.txt",
  ];

  for (const unsafePath of unsafePaths) {
    const zip = new JSZip();
    zip.file(unsafePath, "evil", { createFolders: false });
    const bytes = await zip.generateAsync({ type: "uint8array" });

    await assert.rejects(
      () => parseDeckArchive(bytes),
      (error) => {
        assert.match(error.message, /Unsafe archive entry path/);
        assert.ok(
          error.message.includes(unsafePath),
          `Expected error "${error.message}" to include original path "${unsafePath}"`,
        );
        return true;
      },
      `Expected rejection for ${JSON.stringify(unsafePath)}`,
    );
  }

  // Harmless ./ directory and ./-prefixed relative file must still succeed.
  const benignZip = new JSZip();
  benignZip.folder("./assets");
  benignZip.file("./presentation.json", JSON.stringify({ presentation: { slides: [] } }), {
    createFolders: false,
  });
  const benignBytes = await benignZip.generateAsync({ type: "uint8array" });
  const benignParsed = await parseDeckArchive(benignBytes);
  assert.equal(benignParsed.entryJsonPath, "presentation.json");
});

test("parseDeckArchive rejects archives exceeding maxFiles or actual decompressed maxBytes", async () => {
  const manyZip = new JSZip();
  manyZip.file("a.json", "{}");
  manyZip.file("b.json", "{}");
  manyZip.file("c.json", "{}");
  const manyBytes = await manyZip.generateAsync({ type: "uint8array" });

  await assert.rejects(
    () => parseDeckArchive(manyBytes, { maxFiles: 2 }),
    /maximum file count/,
  );

  // Highly compressible ~100 KB payload: compressed archive is far under 10,000 bytes,
  // while actual decompressed content is 100,000 bytes.
  const bombZip = new JSZip();
  bombZip.file("payload.txt", "A".repeat(100_000));
  const bombBytes = await bombZip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
  assert.ok(
    bombBytes.length < 10_000,
    `Expected compressed bomb (${bombBytes.length}) to be < 10000 bytes`,
  );

  await assert.rejects(
    () => parseDeckArchive(bombBytes, { maxBytes: 10_000 }),
    /maximum decompressed size/,
  );

  // Cumulative multi-entry enforcement: two 40-byte entries exceed maxBytes: 64.
  const multiZip = new JSZip();
  multiZip.file("first.txt", "B".repeat(40));
  multiZip.file("second.txt", "C".repeat(40));
  const multiBytes = await multiZip.generateAsync({
    type: "uint8array",
    compression: "STORE",
  });
  await assert.rejects(
    () => parseDeckArchive(multiBytes, { maxBytes: 64 }),
    /maximum decompressed size/,
  );
});

test("shared archive limits are exported and createDeckArchiveBuffer flags root-escaping relative paths", async () => {
  assert.equal(DEFAULT_ARCHIVE_MAX_FILES, 500);
  assert.equal(DEFAULT_ARCHIVE_MAX_BYTES, 50 * 1024 * 1024);
  assert.equal(LOCAL_MAX_FILES, DEFAULT_ARCHIVE_MAX_FILES);
  assert.equal(LOCAL_MAX_BYTES, DEFAULT_ARCHIVE_MAX_BYTES);

  const result = await createDeckArchiveBuffer({
    presentationData: {
      presentation: {
        metadata: { title: "Escape Check", theme: "default" },
        slides: [
          {
            id: "s1",
            layout: "single-column",
            elements: [{ type: "image", src: "../outside.png" }],
          },
        ],
      },
    },
    filesByPath: new Map([["outside.png", new Uint8Array(ONE_PIXEL_PNG)]]),
  });

  assert.equal(result.assetCount, 0);
  assert.deepEqual(result.missingAssets, [
    { assetPath: "../outside.png", resolvedPath: null },
  ]);
});

test("packPresentation enforces deck-relative resolution order and rejects unsafe output paths", async () => {
  await withTempDir(async (dir) => {
    const deckDir = join(dir, "deck");
    const cwdDir = join(dir, "cwd");
    mkdirSync(join(deckDir, "assets"), { recursive: true });
    mkdirSync(join(cwdDir, "assets"), { recursive: true });

    const deckAssetBytes = Buffer.concat([ONE_PIXEL_PNG, Buffer.from("deck")]);
    const cwdAssetBytes = Buffer.concat([ONE_PIXEL_PNG, Buffer.from("cwd")]);
    writeFileSync(join(deckDir, "assets", "pic.png"), deckAssetBytes);
    writeFileSync(join(cwdDir, "assets", "pic.png"), cwdAssetBytes);

    const deckPath = join(deckDir, "deck.json");
    writeFileSync(
      deckPath,
      JSON.stringify({
        presentation: {
          metadata: { title: "Resolution Order", theme: "default" },
          slides: [
            {
              id: "s1",
              layout: "single-column",
              elements: [{ type: "image", src: "/assets/pic.png" }],
            },
          ],
        },
      }),
    );

    const originalCwd = process.cwd();
    let packed;
    try {
      process.chdir(cwdDir);
      packed = await packPresentation({
        presentationPath: deckPath,
        outputPath: join(dir, "out.apb"),
      });
    } finally {
      process.chdir(originalCwd);
    }

    const parsed = await parseDeckArchive(readFileSync(packed.outputPath));
    assert.deepEqual(
      new Uint8Array(await parsed.filesByPath.get("assets/pic.png").arrayBuffer()),
      new Uint8Array(deckAssetBytes),
    );

    await assert.rejects(
      () => packPresentation({ presentationPath: deckPath, outputPath: deckPath }),
      /cannot overwrite the presentation JSON/,
    );
    await assert.rejects(
      () =>
        packPresentation({
          presentationPath: deckPath,
          outputPath: join(dir, "bad.txt"),
        }),
      /must end with \.apb or \.zip/,
    );
    await assert.rejects(
      () =>
        packPresentation({
          presentationPath: deckPath,
          outputPath: join(deckDir, "assets", "pic.png"),
        }),
      /must end with \.apb or \.zip/,
    );

    // Also verify exact collision check when a packed asset itself has a .zip extension.
    const zipAssetPath = join(deckDir, "bundle.zip");
    writeFileSync(zipAssetPath, Buffer.from("zip-asset"));
    const zipAssetDeckPath = join(deckDir, "zip-asset-deck.json");
    writeFileSync(
      zipAssetDeckPath,
      JSON.stringify({
        presentation: {
          metadata: { title: "Asset Collision", theme: "default" },
          slides: [
            {
              id: "s1",
              layout: "single-column",
              elements: [{ type: "image", src: "./bundle.zip" }],
            },
          ],
        },
      }),
    );
    await assert.rejects(
      () =>
        packPresentation({
          presentationPath: zipAssetDeckPath,
          outputPath: zipAssetPath,
        }),
      /cannot overwrite a packed asset/,
    );
  });
});

test("packPresentation warns when archive exceeds default import file count limit", async () => {
  await withTempDir(async (dir) => {
    const elements = [];
    for (let index = 0; index < DEFAULT_ARCHIVE_MAX_FILES - 1; index += 1) {
      const name = `img-${index}.png`;
      writeFileSync(join(dir, name), ONE_PIXEL_PNG);
      elements.push({ type: "image", src: `./${name}` });
    }
    const deckPath = join(dir, "many.json");
    writeFileSync(
      deckPath,
      JSON.stringify({
        presentation: {
          metadata: { title: "Many Assets", theme: "default" },
          slides: [{ id: "s1", layout: "single-column", elements }],
        },
      }),
    );

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const packed = await packPresentation({
        presentationPath: deckPath,
        outputPath: join(dir, "many.apb"),
      });
      assert.ok(packed.fileCount > DEFAULT_ARCHIVE_MAX_FILES);
    } finally {
      console.warn = originalWarn;
    }

    assert.ok(
      warnings.some((line) => line.includes("exceeding default import limit")),
    );
  });
});

test("apb pack CLI creates a valid portable archive and handles flags and errors", async () => {
  await withTempDir(async (dir) => {
    const outputPath = join(dir, "cli-smoke.apb");
    const stdout = execFileSync(
      process.execPath,
      ["bin/apb.js", "pack", "examples/image-demo.json", "--output", outputPath],
      { cwd: repoRoot, encoding: "utf-8", stdio: "pipe" },
    );

    assert.match(stdout, /Packed archive:/);
    assert.ok(statSync(outputPath).size > 0);

    const parsed = await parseDeckArchive(readFileSync(outputPath));
    assert.equal(parsed.entryJsonPath, "presentation.json");
    assert.deepEqual(parsed.jsonFiles, ["presentation.json"]);
    assert.equal(parsed.manifest.assets.length, 3);

    const helpOutput = execFileSync(
      process.execPath,
      ["bin/apb.js", "pack", "--help"],
      { cwd: repoRoot, encoding: "utf-8", stdio: "pipe" },
    );
    assert.match(helpOutput, /Usage: apb pack/);

    assert.throws(
      () =>
        execFileSync(process.execPath, ["bin/apb.js", "pack"], {
          cwd: repoRoot,
          encoding: "utf-8",
          stdio: "pipe",
        }),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(error.stderr, /Missing presentation JSON path/);
        return true;
      },
    );

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["bin/apb.js", "pack", "examples/image-demo.json", "--bogus"],
          { cwd: repoRoot, encoding: "utf-8", stdio: "pipe" },
        ),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(error.stderr, /Unknown option: --bogus/);
        return true;
      },
    );

    const invalidDeckPath = join(dir, "invalid.json");
    writeFileSync(invalidDeckPath, JSON.stringify({ presentation: {} }));
    assert.throws(
      () =>
        execFileSync(process.execPath, ["bin/apb.js", "pack", invalidDeckPath], {
          cwd: repoRoot,
          encoding: "utf-8",
          stdio: "pipe",
        }),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(error.stderr, /Presentation validation failed/);
        return true;
      },
    );
  });
});
