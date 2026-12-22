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

function startSubpathViewerServer(distRoot) {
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
          filePath = resolveSafeStaticFile(distRoot, subPath || "index.html");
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

async function collectLoadedImages(page, timeoutMs = 10000) {
  return page.evaluate(async (perImageTimeoutMs) => {
    const imgs = Array.from(document.querySelectorAll(".image-element img"));
    await Promise.all(
      imgs.map((img) => {
        img.loading = "eager";
        if (img.complete) {
          return Promise.resolve();
        }
        return new Promise((resolveImg) => {
          const cleanup = () => {
            clearTimeout(timer);
            img.removeEventListener("load", onDone);
            img.removeEventListener("error", onDone);
          };
          const onDone = () => {
            cleanup();
            resolveImg();
          };
          const timer = setTimeout(onDone, perImageTimeoutMs);
          img.addEventListener("load", onDone, { once: true });
          img.addEventListener("error", onDone, { once: true });
        });
      }),
    );

    return {
      source: window.__presentationSource,
      images: imgs.map((img) => ({
        src: img.src,
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
      })),
    };
  }, timeoutMs);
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
    assert.ok(
      !seenPaths.has(entry.path),
      `Duplicate gallery path: ${entry.path}`,
    );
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

test("Hosted viewer under /viewer/ subpath resolves /examples/ images, navigates back to launcher, and imports .apb via input and drop zone", async (t) => {
  const chromePath = getAvailableChromePath();
  if (!chromePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "apb-hosted-viewer-test-"));
  const testDistRoot = join(tempDir, "dist");
  const apbPath = join(tempDir, "image-demo.apb");
  let server;
  let browser;

  try {
    execFileSync(
      "npm",
      ["run", "build", "--", "--outDir", testDistRoot, "--emptyOutDir"],
      { cwd: repoRoot, stdio: "inherit" },
    );

    const packed = await packPresentation({
      presentationPath: resolve(examplesRoot, "image-demo.json"),
      outputPath: apbPath,
    });
    assert.equal(packed.assetCount, 3);
    assert.deepEqual(packed.missingAssets, []);
    const apbBase64 = readFileSync(apbPath).toString("base64");

    const started = await startSubpathViewerServer(testDistRoot);
    server = started.server;
    const { baseUrl } = started;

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

    const urlDeckCheck = await collectLoadedImages(page);
    assert.equal(urlDeckCheck.source?.kind, "remote");
    assert.equal(urlDeckCheck.source?.hasLocalAssets, false);
    assert.ok(urlDeckCheck.images.length >= 5);
    for (const img of urlDeckCheck.images) {
      assert.ok(
        img.src.startsWith(`${baseUrl}examples/assets/`),
        `Expected subpath-rewritten image URL under ${baseUrl}examples/assets/, got ${img.src}`,
      );
      assert.ok(
        img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        `Expected image to load with naturalWidth > 0: ${JSON.stringify(img)}`,
      );
    }

    // 2. Settings panel "Open Another Deck" button navigates cleanly back to launcher
    await page.click("#settings-btn");
    await page.waitForFunction(() => {
      const panel = document.getElementById("settings-panel");
      const btn = document.getElementById("open-another-deck-btn");
      if (!panel || !btn || !panel.classList.contains("visible")) {
        return false;
      }
      const styles = getComputedStyle(panel);
      return styles.visibility === "visible" && Number(styles.opacity) >= 0.99;
    });
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded" }),
      page.click("#open-another-deck-btn"),
    ]);
    await page.waitForSelector("#deck-drop-zone");

    const launcherCheck = await page.evaluate(() => {
      const dropZone = document.getElementById("deck-drop-zone");
      const tabs = Array.from(document.querySelectorAll(".deck-launcher-tab"));
      const tabKeys = tabs.map((tab) => tab.dataset.tab);
      const tabIndexes = tabs.map((tab) => tab.getAttribute("tabindex"));
      const visibleGalleryCards = Array.from(
        document.querySelectorAll("#deck-gallery-quick .deck-gallery-card"),
      ).map((card) => ({
        id: card.dataset.exampleId,
        href: card.getAttribute("href"),
      }));

      return {
        source: window.__presentationSource,
        dropZoneRole: dropZone?.getAttribute("role"),
        hasPackageInput: Boolean(document.getElementById("deck-package-input")),
        tabKeys,
        tabIndexes,
        visibleGalleryCards,
      };
    });

    assert.equal(launcherCheck.source?.kind, "launcher");
    assert.equal(launcherCheck.source?.hasLocalAssets, false);
    assert.equal(launcherCheck.dropZoneRole, "button");
    assert.equal(launcherCheck.hasPackageInput, true);
    assert.deepEqual(launcherCheck.tabKeys, [
      "package",
      "folder",
      "paste",
      "examples",
    ]);
    assert.deepEqual(launcherCheck.tabIndexes, ["0", "-1", "-1", "-1"]);
    assert.deepEqual(
      launcherCheck.visibleGalleryCards,
      EXAMPLE_DECK_GALLERY.map((entry) => ({
        id: entry.id,
        href: `?presentation=${entry.path}`,
      })),
    );

    // 3. Import .apb archive via file input
    const fileInput = await page.$("input#deck-package-input");
    assert.ok(fileInput, "Expected input#deck-package-input on launcher");
    await fileInput.uploadFile(apbPath);

    await page.waitForFunction(
      () =>
        window.__presentationSource?.kind === "local" &&
        window.Reveal?.isReady?.() === true,
    );

    const archiveCheck = await collectLoadedImages(page);
    assert.equal(archiveCheck.source?.kind, "local");
    assert.equal(archiveCheck.source?.hasLocalAssets, true);
    assert.ok(archiveCheck.images.length >= 5);
    for (const img of archiveCheck.images) {
      assert.ok(
        img.src.startsWith("blob:"),
        `Expected archive image to resolve to blob: URL, got ${img.src}`,
      );
      assert.ok(
        img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        `Expected blob image to load with naturalWidth > 0: ${JSON.stringify(img)}`,
      );
    }

    // 4. Import .apb archive via drag-and-drop onto #deck-drop-zone
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#deck-drop-zone");

    const dragoverActive = await page.evaluate((base64Data) => {
      const binary = atob(base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const file = new File([bytes], "image-demo.apb", {
        type: "application/zip",
      });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);

      const dropZone = document.getElementById("deck-drop-zone");
      dropZone.dispatchEvent(
        new DragEvent("dragenter", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
        }),
      );
      dropZone.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
        }),
      );
      const hadActiveClass = dropZone.classList.contains("is-dragover");
      dropZone.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
        }),
      );
      return hadActiveClass;
    }, apbBase64);

    assert.equal(dragoverActive, true);
    await page.waitForFunction(
      () =>
        window.__presentationSource?.kind === "local" &&
        window.Reveal?.isReady?.() === true,
    );

    const dropCheck = await collectLoadedImages(page);
    assert.equal(dropCheck.source?.kind, "local");
    assert.equal(dropCheck.source?.hasLocalAssets, true);
    assert.ok(dropCheck.images.length >= 5);
    for (const img of dropCheck.images) {
      assert.ok(
        img.src.startsWith("blob:"),
        `Expected dropped archive image to resolve to blob: URL, got ${img.src}`,
      );
      assert.ok(
        img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        `Expected dropped blob image to load with naturalWidth > 0: ${JSON.stringify(img)}`,
      );
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) {
          await new Promise((resolveClose) => server.close(resolveClose));
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }
});
