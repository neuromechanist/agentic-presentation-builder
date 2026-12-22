import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { validatePresentation } from "../src/validator/index.js";
import { isLocalAssetReference } from "../src/utils/deck-archive.js";
import { EXAMPLE_DECK_GALLERY } from "../src/utils/example-gallery.js";
import { packPresentation } from "../src/export/pack.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";

const testFilePath = fileURLToPath(import.meta.url);
const repoRoot = dirname(dirname(testFilePath));
const examplesRoot = resolve(repoRoot, "examples");
const distRoot = resolve(repoRoot, "dist");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function resolveExampleAssetOnDisk(assetPath, deckFilePath) {
  if (assetPath.startsWith("/examples/")) {
    return resolve(examplesRoot, assetPath.slice("/examples/".length));
  }

  if (assetPath.startsWith("/")) {
    return resolve(repoRoot, assetPath.slice(1));
  }

  return resolve(dirname(deckFilePath), assetPath);
}

function collectLocalAssets(presentationData) {
  const assets = [];
  const brandingLogo = presentationData.presentation?.metadata?.branding?.logo;

  if (brandingLogo?.src && isLocalAssetReference(brandingLogo.src)) {
    assets.push({ field: "metadata.branding.logo.src", src: brandingLogo.src });
  }

  (presentationData.presentation?.slides || []).forEach((slide, slideIdx) => {
    if (
      slide.background &&
      isLocalAssetReference(slide.background, { isBackground: true })
    ) {
      assets.push({
        field: `slides[${slideIdx}].background`,
        src: slide.background,
      });
    }

    (slide.elements || []).forEach((element, elIdx) => {
      if (
        element.type === "image" &&
        element.src &&
        isLocalAssetReference(element.src)
      ) {
        assets.push({
          field: `slides[${slideIdx}].elements[${elIdx}].src`,
          src: element.src,
        });
      }
    });
  });

  return assets;
}

function resolveSafeStaticFile(rootDir, relativeRequestPath) {
  const cleaned = relativeRequestPath.replace(/^\/+/, "");
  const target = resolve(rootDir, cleaned);
  if (target !== rootDir && !target.startsWith(`${rootDir}${sep}`)) {
    return null;
  }
  return target;
}

function startSubpathViewerServer() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      try {
        const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(requestUrl.pathname);

        if (pathname === "/viewer") {
          res.writeHead(302, { Location: "/viewer/" });
          res.end();
          return;
        }

        // Intentionally only serve under /viewer/ so origin-root /examples/* 404s.
        if (!pathname.startsWith("/viewer/")) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }

        const subPath = pathname.slice("/viewer/".length);
        let filePath;

        if (subPath.startsWith("examples/")) {
          filePath = resolveSafeStaticFile(
            examplesRoot,
            subPath.slice("examples/".length),
          );
        } else {
          filePath = resolveSafeStaticFile(
            distRoot,
            subPath || "index.html",
          );
        }

        if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }

        const contentType =
          MIME_TYPES[extname(filePath).toLowerCase()] ||
          "application/octet-stream";
        res.writeHead(200, { "Content-Type": contentType });
        res.end(readFileSync(filePath));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(error.message);
      }
    });

    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${address.port}/viewer/`,
      });
    });
  });
}

function getAvailableChromePath() {
  try {
    return resolveChromeExecutablePath();
  } catch {
    return null;
  }
}

test("EXAMPLE_DECK_GALLERY metadata is complete and excludes comprehensive-demo.json", () => {
  assert.ok(Array.isArray(EXAMPLE_DECK_GALLERY));
  assert.ok(EXAMPLE_DECK_GALLERY.length >= 8);

  const seenIds = new Set();
  const seenPaths = new Set();

  for (const entry of EXAMPLE_DECK_GALLERY) {
    assert.ok(entry.id && typeof entry.id === "string");
    assert.ok(!seenIds.has(entry.id), `Duplicate gallery id: ${entry.id}`);
    seenIds.add(entry.id);

    assert.ok(entry.title && entry.title.trim().length > 0);
    assert.ok(entry.description && entry.description.trim().length > 0);
    assert.match(entry.path, /^\.\/examples\/[a-z0-9-]+\.json$/);
    assert.ok(!seenPaths.has(entry.path), `Duplicate gallery path: ${entry.path}`);
    seenPaths.add(entry.path);

    assert.ok(Array.isArray(entry.tags) && entry.tags.length > 0);
    for (const tag of entry.tags) {
      assert.ok(typeof tag === "string" && tag.trim().length > 0);
    }

    assert.notEqual(
      entry.path,
      "./examples/comprehensive-demo.json",
      "comprehensive-demo.json references a missing asset and must be omitted",
    );
  }
});

test("Every EXAMPLE_DECK_GALLERY deck passes schema validation and has zero missing local assets", () => {
  for (const entry of EXAMPLE_DECK_GALLERY) {
    const deckFilePath = resolve(repoRoot, entry.path);
    assert.ok(
      existsSync(deckFilePath),
      `Gallery entry ${entry.id} missing file: ${deckFilePath}`,
    );

    const presentationData = JSON.parse(readFileSync(deckFilePath, "utf-8"));
    const validation = validatePresentation(presentationData);
    assert.equal(
      validation.valid,
      true,
      `Gallery entry ${entry.id} failed validation: ${JSON.stringify(validation.errors)}`,
    );

    const localAssets = collectLocalAssets(presentationData);
    for (const asset of localAssets) {
      const resolvedPath = resolveExampleAssetOnDisk(asset.src, deckFilePath);
      assert.ok(
        resolvedPath.startsWith(`${examplesRoot}${sep}`),
        `Asset ${asset.src} in ${entry.id} (${asset.field}) escapes examples/: ${resolvedPath}`,
      );
      assert.ok(
        existsSync(resolvedPath) && statSync(resolvedPath).isFile(),
        `Missing local asset ${asset.src} referenced by ${entry.id} (${asset.field}) at ${resolvedPath}`,
      );
    }
  }
});

test("Hosted viewer under /viewer/ subpath resolves /examples/ images and imports .apb archives", async (t) => {
  const chromePath = getAvailableChromePath();
  if (!chromePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  if (!existsSync(resolve(distRoot, "index.html"))) {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
  }

  const tempDir = mkdtempSync(join(tmpdir(), "apb-hosted-viewer-test-"));
  const apbPath = join(tempDir, "image-demo.apb");
  const { server, baseUrl } = await startSubpathViewerServer();
  let browser;

  try {
    const packed = await packPresentation({
      presentationPath: resolve(examplesRoot, "image-demo.json"),
      outputPath: apbPath,
    });
    assert.equal(packed.assetCount, 3);
    assert.deepEqual(packed.missingAssets, []);

    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    page.setDefaultTimeout(15000);

    // 1. Subpath URL-loaded deck rewrites /examples/... assets under /viewer/examples/
    const deckUrl = `${baseUrl}?presentation=./examples/image-demo.json`;
    await page.goto(deckUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.Reveal?.isReady?.() === true);

    // Force eager loading of deferred slide images so every image is checked.
    const urlDeckCheck = await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll(".image-element img"));
      await Promise.all(
        imgs.map((img) => {
          img.loading = "eager";
          if (img.complete && img.naturalWidth > 0) {
            return Promise.resolve();
          }
          return new Promise((resolveImg) => {
            img.addEventListener("load", resolveImg, { once: true });
            img.addEventListener("error", resolveImg, { once: true });
          });
        }),
      );

      return {
        source: window.__presentationSource,
        images: imgs.map((img) => ({
          src: img.src,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        })),
      };
    });

    assert.equal(urlDeckCheck.source?.kind, "remote");
    assert.equal(urlDeckCheck.source?.hasLocalAssets, false);
    assert.ok(urlDeckCheck.images.length >= 5);
    for (const img of urlDeckCheck.images) {
      assert.ok(
        img.src.startsWith(`${baseUrl}examples/assets/`),
        `Expected subpath-rewritten image URL under ${baseUrl}examples/assets/, got ${img.src}`,
      );
      assert.ok(
        img.naturalWidth > 0 && img.naturalHeight > 0,
        `Expected image to load with naturalWidth > 0: ${JSON.stringify(img)}`,
      );
    }

    // Verify Settings panel exposes "Open Another Deck"
    await page.click("#settings-btn");
    const openAnotherDeckExists = await page.evaluate(() => {
      const btn = document.querySelector(
        '[data-settings-action="open-another-deck"]',
      );
      return Boolean(btn && !btn.disabled);
    });
    assert.equal(openAnotherDeckExists, true);

    // 2. Launcher view renders drop zone, tabs, and gallery cards, then loads an .apb package
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#deck-drop-zone");

    const launcherCheck = await page.evaluate(() => {
      const tabKeys = Array.from(
        document.querySelectorAll(".deck-launcher-tab"),
      ).map((tab) => tab.dataset.tab);
      const visibleGalleryCards = Array.from(
        document.querySelectorAll("#deck-gallery-quick .deck-gallery-card"),
      ).map((card) => ({
        id: card.dataset.exampleId,
        href: card.getAttribute("href"),
      }));

      return {
        source: window.__presentationSource,
        hasDropZone: Boolean(document.getElementById("deck-drop-zone")),
        hasPackageInput: Boolean(document.getElementById("deck-package-input")),
        tabKeys,
        visibleGalleryCards,
      };
    });

    assert.equal(launcherCheck.source?.kind, "launcher");
    assert.equal(launcherCheck.source?.hasLocalAssets, false);
    assert.equal(launcherCheck.hasDropZone, true);
    assert.equal(launcherCheck.hasPackageInput, true);
    assert.deepEqual(launcherCheck.tabKeys, [
      "package",
      "folder",
      "paste",
      "examples",
    ]);
    assert.equal(
      launcherCheck.visibleGalleryCards.length,
      EXAMPLE_DECK_GALLERY.length,
    );

    const fileInput = await page.$("input#deck-package-input");
    assert.ok(fileInput, "Expected input#deck-package-input on launcher");
    await fileInput.uploadFile(apbPath);

    await page.waitForFunction(
      () =>
        window.__presentationSource?.kind === "local" &&
        window.Reveal?.isReady?.() === true,
    );

    const archiveCheck = await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll(".image-element img"));
      await Promise.all(
        imgs.map((img) => {
          img.loading = "eager";
          if (img.complete && img.naturalWidth > 0) {
            return Promise.resolve();
          }
          return new Promise((resolveImg) => {
            img.addEventListener("load", resolveImg, { once: true });
            img.addEventListener("error", resolveImg, { once: true });
          });
        }),
      );

      return {
        source: window.__presentationSource,
        images: imgs.map((img) => ({
          src: img.src,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        })),
      };
    });

    assert.equal(archiveCheck.source?.kind, "local");
    assert.equal(archiveCheck.source?.hasLocalAssets, true);
    assert.ok(archiveCheck.images.length >= 5);
    for (const img of archiveCheck.images) {
      assert.ok(
        img.src.startsWith("blob:"),
        `Expected archive image to resolve to blob: URL, got ${img.src}`,
      );
      assert.ok(
        img.naturalWidth > 0 && img.naturalHeight > 0,
        `Expected blob image to load with naturalWidth > 0: ${JSON.stringify(img)}`,
      );
    }
  } finally {
    await browser?.close();
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(tempDir, { recursive: true, force: true });
  }
});
