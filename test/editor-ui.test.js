import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import puppeteer from "puppeteer-core";
import { validatePresentation } from "../src/validator/index.js";
import { packPresentation } from "../src/export/pack.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";
import { startLocalPresentationServer } from "../src/utils/local-presentation-server.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

let chromeExecutablePath = null;
try {
  chromeExecutablePath = resolveChromeExecutablePath();
} catch {
  chromeExecutablePath = null;
}

async function openPresentationPage(browser, relativeDeckPath) {
  const presentationPath = resolve(REPO_ROOT, relativeDeckPath);
  const serverInfo = await startLocalPresentationServer({
    host: "127.0.0.1",
    open: false,
    port: 0,
    presentationPath,
  });

  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });

  try {
    await page.goto(serverInfo.presentationUrl, {
      waitUntil: "networkidle0",
      timeout: 30000,
    });
    await page.waitForFunction(
      () =>
        Boolean(window.Reveal?.isReady?.()) &&
        Boolean(window.__presentationEditor),
      { timeout: 15000 },
    );
  } catch (error) {
    await page.close().catch(() => {});
    await serverInfo.server.close().catch(() => {});
    throw error;
  }

  return {
    page,
    pageErrors,
    serverInfo,
    async cleanup() {
      await page.close().catch(() => {});
      await serverInfo.server.close().catch(() => {});
    },
  };
}

async function waitForRevealReady(page) {
  await page.waitForFunction(() => Boolean(window.Reveal?.isReady?.()), {
    timeout: 15000,
  });
}

test("Companion Editor drawer workflow on hello-world.json (Inspector, Raw JSON, shortcuts, Escape, Undo/Redo, export)", async (t) => {
  if (!chromeExecutablePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  const browser = await puppeteer.launch({
    executablePath: chromeExecutablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  let session;
  try {
    session = await openPresentationPage(browser, "examples/hello-world.json");
    const { page, pageErrors } = session;

    // 1. Pressing 'E' opens #companion-editor-drawer and keeps Reveal rendered beside it
    assert.equal(
      await page.evaluate(() => window.__presentationEditor.isOpen()),
      false,
    );
    await page.keyboard.press("e");
    await page.waitForFunction(() => {
      const drawer = document.getElementById("companion-editor-drawer");
      if (
        !drawer ||
        !document.body.classList.contains("editor-open") ||
        window.__presentationEditor.isOpen() !== true
      ) {
        return false;
      }
      const rect = drawer.getBoundingClientRect();
      return rect.width >= 400 && rect.right <= window.innerWidth + 1;
    });

    const layoutMetrics = await page.evaluate(() => {
      const drawer = document.getElementById("companion-editor-drawer");
      const reveal = document.querySelector("body > .reveal");
      return {
        drawerAriaHidden: drawer.getAttribute("aria-hidden"),
        drawerRect: drawer.getBoundingClientRect().toJSON(),
        revealRect: reveal.getBoundingClientRect().toJSON(),
        viewportWidth: window.innerWidth,
        fitText: drawer.querySelector("[data-editor-fit-pill]")?.textContent,
      };
    });
    assert.equal(layoutMetrics.drawerAriaHidden, "false");
    assert.ok(layoutMetrics.drawerRect.width >= 400);
    assert.ok(layoutMetrics.drawerRect.right <= layoutMetrics.viewportWidth + 1);
    assert.ok(layoutMetrics.revealRect.width > 500);
    assert.ok(
      layoutMetrics.revealRect.right <= layoutMetrics.drawerRect.left + 2,
      "Reveal canvas should sit beside the right-docked editor drawer",
    );

    // Wait for fit-score pill to populate from presentation-audit-updated
    await page.waitForFunction(() =>
      /^Fit \d+\/100$/.test(
        document.querySelector("#companion-editor-drawer [data-editor-fit-pill]")
          ?.textContent || "",
      ),
    );

    // 2. Editing slide title and text content in Inspector updates live slide DOM without reload
    const originalHeading = await page.evaluate(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent,
    );
    assert.equal(originalHeading, "Hello World");

    await page.evaluate(() => {
      const titleInput = document.querySelector(
        '#companion-editor-drawer [data-slide-field="title"]',
      );
      titleInput.value = "Updated Slide One";
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
      titleInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await page.waitForFunction(
      () =>
        document
          .querySelector(".reveal .slides > section.present")
          ?.getAttribute("data-slide-title") === "Updated Slide One",
    );

    await page.evaluate(() => {
      const contentArea = document.querySelector(
        '#companion-editor-drawer [data-element-index="0"][data-element-field="content"]',
      );
      contentArea.value = "# Live Edited Heading";
      contentArea.dispatchEvent(new Event("input", { bubbles: true }));
      contentArea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Live Edited Heading",
    );

    // 3. Undo and Redo restore prior slide content
    await page.click('#companion-editor-drawer [data-editor-action="undo"]');
    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Hello World",
    );

    await page.click('#companion-editor-drawer [data-editor-action="redo"]');
    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Live Edited Heading",
    );

    // 4. Clicking + Slide and Move Up / Down adds and reorders slides cleanly
    const initialSlideCount = await page.evaluate(() =>
      window.Reveal.getTotalSlides(),
    );
    assert.equal(initialSlideCount, 3);

    await page.click(
      '#companion-editor-drawer [data-editor-action="add-slide"]',
    );
    await page.waitForFunction(() => window.Reveal.getTotalSlides() === 4);

    const afterAddIndex = await page.evaluate(
      () => window.Reveal.getIndices().h,
    );
    assert.equal(afterAddIndex, 1);

    await page.click(
      '#companion-editor-drawer [data-editor-action="move-slide-down"]',
    );
    await page.waitForFunction(() => window.Reveal.getIndices().h === 2);

    await page.click(
      '#companion-editor-drawer [data-editor-action="move-slide-up"]',
    );
    await page.waitForFunction(() => window.Reveal.getIndices().h === 1);

    // Verify valid navigation across reordered slides
    await page.evaluate(() => window.Reveal.slide(0, 0, -1));
    await page.waitForFunction(() => window.Reveal.getIndices().h === 0);

    // 4b. Verify slide background + layout + element CRUD hot-reload cleanly via Reveal.sync()
    await page.evaluate(() => {
      const bgInput = document.querySelector(
        '#companion-editor-drawer [data-slide-field="background"]',
      );
      bgInput.value = "#0f172a";
      bgInput.dispatchEvent(new Event("input", { bubbles: true }));
      bgInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => {
      const bgEl = document.querySelector(
        ".reveal .backgrounds .slide-background.present",
      );
      return (
        bgEl &&
        window.getComputedStyle(bgEl).backgroundColor === "rgb(15, 23, 42)"
      );
    });

    // Switch slide 2 to two-column, verify area dropdown updates, add a callout element
    await page.evaluate(() => window.Reveal.slide(1, 0, -1));
    await page.waitForFunction(() => window.Reveal.getIndices().h === 1);
    await page.select(
      '#companion-editor-drawer [data-slide-field="layout"]',
      "two-column",
    );
    await page.waitForFunction(() => {
      const options = Array.from(
        document.querySelectorAll(
          '#companion-editor-drawer [data-element-index="0"][data-element-field="position.area"] option',
        ),
      ).map((opt) => opt.value);
      return options.includes("left") && options.includes("right");
    });
    await page.select(
      '#companion-editor-drawer [data-editor-field="new-element-type"]',
      "callout",
    );
    await page.click(
      '#companion-editor-drawer [data-editor-action="add-element"]',
    );
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector(".reveal .slides > section.present .callout"),
      ),
    );
    await page.evaluate(() => window.Reveal.slide(0, 0, -1));
    await page.waitForFunction(() => window.Reveal.getIndices().h === 0);

    // 5. Typing o, s, p, e, Space inside an editor input inserts characters and does NOT trigger shortcuts
    const notesSelector =
      '#companion-editor-drawer [data-slide-field="speakerNotes"]';
    await page.focus(notesSelector);
    await page.keyboard.type("ospe test");
    const shortcutGuardState = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return {
        value: el.value,
        slideIndex: window.Reveal.getIndices().h,
        overviewOpen: Boolean(window.__presentationOverview?.isOpen?.()),
        editorOpen: window.__presentationEditor.isOpen(),
        presentationMode: document.body.classList.contains("presentation-mode"),
      };
    }, notesSelector);
    assert.equal(shortcutGuardState.value, "ospe test");
    assert.equal(shortcutGuardState.slideIndex, 0);
    assert.equal(shortcutGuardState.overviewOpen, false);
    assert.equal(shortcutGuardState.editorOpen, true);
    assert.equal(shortcutGuardState.presentationMode, false);

    // 6. Escape while focused in editor input blurs input without closing drawer; second Escape closes drawer without opening Overview
    await page.keyboard.press("Escape");
    const afterFirstEscape = await page.evaluate((sel) => ({
      isFocused: document.activeElement === document.querySelector(sel),
      editorOpen: window.__presentationEditor.isOpen(),
      overviewOpen: Boolean(window.__presentationOverview?.isOpen?.()),
    }), notesSelector);
    assert.equal(afterFirstEscape.isFocused, false);
    assert.equal(afterFirstEscape.editorOpen, true);
    assert.equal(afterFirstEscape.overviewOpen, false);

    await page.keyboard.press("Escape");
    const afterSecondEscape = await page.evaluate(() => ({
      editorOpen: window.__presentationEditor.isOpen(),
      bodyHasClass: document.body.classList.contains("editor-open"),
      overviewOpen: Boolean(window.__presentationOverview?.isOpen?.()),
    }));
    assert.equal(afterSecondEscape.editorOpen, false);
    assert.equal(afterSecondEscape.bodyHasClass, false);
    assert.equal(afterSecondEscape.overviewOpen, false);

    // Re-open editor via 'E' for Raw JSON and export checks
    await page.keyboard.press("e");
    await page.waitForFunction(() => {
      const drawer = document.getElementById("companion-editor-drawer");
      return (
        window.__presentationEditor.isOpen() &&
        drawer &&
        drawer.getBoundingClientRect().right <= window.innerWidth + 1
      );
    });

    // 7. Raw JSON tab: invalid JSON shows validation banner while keeping live slide intact; valid JSON updates live slide
    await page.click('#companion-editor-drawer [data-editor-tab="raw"]');
    const rawSelector = "#companion-editor-drawer [data-editor-raw-textarea]";
    await page.waitForSelector(rawSelector);

    await page.evaluate((sel) => {
      const ta = document.querySelector(sel);
      ta.value = "{ invalid json";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, rawSelector);

    await page.waitForFunction(() =>
      Boolean(
        document.querySelector(
          "#companion-editor-drawer .editor-validation-banner-error",
        ),
      ),
    );

    const liveSlideIntact = await page.evaluate(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent,
    );
    assert.equal(liveSlideIntact, "Live Edited Heading");

    // Schema error (valid JSON syntax, invalid layout enum) shows path + message while keeping live slide intact
    await page.evaluate((sel) => {
      const ta = document.querySelector(sel);
      ta.value = JSON.stringify({ layout: "not-a-layout", elements: [] });
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, rawSelector);
    await page.waitForFunction(() => {
      const text =
        document.querySelector(
          "#companion-editor-drawer .editor-validation-banner-error",
        )?.textContent || "";
      return text.includes("Schema Error") && text.includes("/presentation/slides/0/layout");
    });

    // Fix the JSON in Raw JSON tab -> clears error banner and updates live slide
    await page.evaluate((sel) => {
      const store = window.__presentationEditor.getStore();
      const slide = structuredClone(
        store.getState().canonicalDeck.presentation.slides[0],
      );
      slide.elements[0].content = "# Raw JSON Updated";
      const ta = document.querySelector(sel);
      ta.value = JSON.stringify(slide, null, 2);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, rawSelector);

    await page.waitForFunction(
      () =>
        !document.querySelector(
          "#companion-editor-drawer .editor-validation-banner-error",
        ) &&
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Raw JSON Updated",
    );

    // 8. Export store JSON & .apb archive buffer verification
    const exportCheck = await page.evaluate(async () => {
      const store = window.__presentationEditor.getStore();
      const jsonString = store.exportJsonString();
      const archiveResult = await store.exportArchiveBuffer();
      const bytes = archiveResult?.buffer ?? archiveResult;
      return {
        jsonString,
        archiveBytes: Array.from(bytes),
        assetCount: archiveResult?.assetCount ?? 0,
      };
    });

    assert.equal(
      exportCheck.jsonString.includes("blob:"),
      false,
      "Exported canonical JSON must not contain blob: URLs",
    );
    const parsedExported = JSON.parse(exportCheck.jsonString);
    const validation = validatePresentation(parsedExported);
    assert.equal(validation.valid, true);
    assert.equal(
      parsedExported.presentation.slides[0].elements[0].content,
      "# Raw JSON Updated",
    );

    const zipBytes = Uint8Array.from(exportCheck.archiveBytes);
    assert.ok(zipBytes.byteLength > 0);
    const loadedZip = await JSZip.loadAsync(zipBytes);
    assert.ok(loadedZip.file("presentation.json"));
    assert.ok(loadedZip.file("manifest.json"));

    // 9. Close editor, open Slide Overview (O), verify overview reflects hot-reloaded 4 slides & updated title
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !window.__presentationEditor.isOpen());
    await page.keyboard.press("o");
    await page.waitForFunction(
      () =>
        document
          .getElementById("slide-overview-overlay")
          ?.classList.contains("visible") &&
        document.querySelectorAll("#slide-overview-overlay .overview-card")
          .length === 4,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !window.__presentationOverview.isOpen());

    // 10. Settings panel button opens Companion Editor
    await page.click("#settings-btn");
    await page.waitForFunction(() => {
      const panel = document.getElementById("settings-panel");
      if (!panel?.classList.contains("visible")) return false;
      const style = window.getComputedStyle(panel);
      return (
        style.visibility === "visible" && Number.parseFloat(style.opacity) > 0.9
      );
    });
    await page.click('#settings-panel [data-settings-action="editor"]');
    await page.waitForFunction(() => window.__presentationEditor.isOpen());

    assert.deepEqual(
      pageErrors,
      [],
      `Expected zero uncaught pageerror events, got: ${pageErrors.join("; ")}`,
    );
  } finally {
    await session?.cleanup();
    await browser.close();
  }
});

test("Companion Editor hot-reload on .apb image-demo.json preserves loaded images and cached ObjectURLs", async (t) => {
  if (!chromeExecutablePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "apb-editor-ui-test-"));
  const apbPath = join(tempDir, "image-demo.apb");
  let serverInfo;
  let browser;
  let page;

  try {
    const packed = await packPresentation({
      presentationPath: resolve(REPO_ROOT, "examples/image-demo.json"),
      outputPath: apbPath,
    });
    assert.equal(packed.assetCount, 3);
    assert.deepEqual(packed.missingAssets, []);

    serverInfo = await startLocalPresentationServer({
      host: "127.0.0.1",
      open: false,
      port: 0,
      presentationPath: resolve(REPO_ROOT, "examples/hello-world.json"),
    });

    browser = await puppeteer.launch({
      executablePath: chromeExecutablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });

    // Open launcher root (no ?presentation= query param)
    const launcherUrl = new URL("./", serverInfo.presentationUrl).toString();
    await page.goto(launcherUrl, { waitUntil: "networkidle0", timeout: 30000 });
    await page.waitForSelector("#deck-package-input");

    // Upload the packed image-demo.apb archive
    const fileInput = await page.$("#deck-package-input");
    await fileInput.uploadFile(apbPath);

    await waitForRevealReady(page);
    await page.waitForFunction(() => Boolean(window.__presentationEditor));

    // Navigate to slide 2 (single-centered-image) and verify image is loaded via blob: URL
    await page.evaluate(() => window.Reveal.slide(1, 0, -1));
    await page.waitForFunction(() => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    // Spy on URL.createObjectURL and URL.revokeObjectURL before hot-reloading a text edit
    const beforeHotReload = await page.evaluate(() => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      window.__objectUrlCounts = { created: 0, revoked: 0 };
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (...args) => {
        window.__objectUrlCounts.created += 1;
        return origCreate(...args);
      };
      URL.revokeObjectURL = (...args) => {
        window.__objectUrlCounts.revoked += 1;
        return origRevoke(...args);
      };
      return {
        src: img.src,
        naturalWidth: img.naturalWidth,
      };
    });

    assert.match(beforeHotReload.src, /^blob:/);
    assert.ok(beforeHotReload.naturalWidth > 0);

    // Open editor and edit the heading text on slide 2
    await page.keyboard.press("e");
    await page.waitForFunction(() => window.__presentationEditor.isOpen());

    await page.evaluate(() => {
      const contentArea = document.querySelector(
        '#companion-editor-drawer [data-element-index="0"][data-element-field="content"]',
      );
      contentArea.value = "## Cached Image Still Crisp";
      contentArea.dispatchEvent(new Event("input", { bubbles: true }));
      contentArea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h2")
          ?.textContent === "Cached Image Still Crisp",
    );

    await page.waitForFunction(() => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    const afterHotReload = await page.evaluate(async () => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      const store = window.__presentationEditor.getStore();
      const jsonString = store.exportJsonString();
      const archiveResult = await store.exportArchiveBuffer();
      return {
        src: img.src,
        naturalWidth: img.naturalWidth,
        counts: window.__objectUrlCounts,
        jsonHasBlob: jsonString.includes("blob:"),
        archiveAssetCount: archiveResult.assetCount,
        archiveByteLength: archiveResult.buffer.byteLength,
      };
    });

    assert.equal(afterHotReload.src, beforeHotReload.src);
    assert.ok(afterHotReload.naturalWidth > 0);
    assert.equal(
      afterHotReload.counts.created,
      0,
      "Cached image ObjectURL must be reused without creating new blob URLs",
    );
    assert.equal(
      afterHotReload.counts.revoked,
      0,
      "Cached image ObjectURL must not be revoked prematurely during hot-reload",
    );
    assert.equal(
      afterHotReload.jsonHasBlob,
      false,
      "Canonical exported JSON must remain free of blob: URLs",
    );
    assert.equal(afterHotReload.archiveAssetCount, 3);
    assert.ok(afterHotReload.archiveByteLength > 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await serverInfo?.server?.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// Keep readFileSync import referenced for parity check on examples/image-demo.json
test("examples/image-demo.json stays schema-valid", () => {
  const raw = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "examples/image-demo.json"), "utf-8"),
  );
  assert.equal(validatePresentation(raw).valid, true);
});
