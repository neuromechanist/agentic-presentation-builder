import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

    // 2. Editing slide title and live typing in Inspector textarea updates DOM while preserving focus (T4)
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

    const contentSel =
      '#companion-editor-drawer [data-element-index="0"][data-element-field="content"]';
    await page.focus(contentSel);
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.setSelectionRange(0, el.value.length);
    }, contentSel);
    await page.keyboard.type("# Live Edited Heading");

    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Live Edited Heading",
    );
    const focusPreservedDuringLiveTyping = await page.evaluate(
      (sel) => document.activeElement === document.querySelector(sel),
      contentSel,
    );
    assert.equal(
      focusPreservedDuringLiveTyping,
      true,
      "Textarea must retain focus during debounced live typing updates",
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

    // 4. Clicking + Slide and Move Up / Down adds and reorders slides cleanly (T2: assert exact DOM slide order)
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

    await page.evaluate(() => {
      const titleInput = document.querySelector(
        '#companion-editor-drawer [data-slide-field="title"]',
      );
      titleInput.value = "Inserted Reorder Slide";
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
      titleInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(
      () =>
        document
          .querySelector(".reveal .slides > section.present")
          ?.getAttribute("data-slide-title") === "Inserted Reorder Slide",
    );

    const getOrderedSlideTitles = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll(".reveal .slides > section")).map(
          (sec) =>
            sec.getAttribute("data-slide-title") ||
            sec.querySelector("h1, h2")?.textContent?.trim() ||
            "",
        ),
      );

    assert.deepEqual(await getOrderedSlideTitles(), [
      "Updated Slide One",
      "Inserted Reorder Slide",
      "What is This?",
      "Thank You!",
    ]);

    await page.click(
      '#companion-editor-drawer [data-editor-action="move-slide-down"]',
    );
    await page.waitForFunction(() => window.Reveal.getIndices().h === 2);
    assert.equal(
      await page.evaluate(() => window.Reveal.getTotalSlides()),
      4,
    );
    assert.deepEqual(await getOrderedSlideTitles(), [
      "Updated Slide One",
      "What is This?",
      "Inserted Reorder Slide",
      "Thank You!",
    ]);

    await page.click(
      '#companion-editor-drawer [data-editor-action="move-slide-up"]',
    );
    await page.waitForFunction(() => window.Reveal.getIndices().h === 1);
    assert.equal(
      await page.evaluate(() => window.Reveal.getTotalSlides()),
      4,
    );
    assert.deepEqual(await getOrderedSlideTitles(), [
      "Updated Slide One",
      "Inserted Reorder Slide",
      "What is This?",
      "Thank You!",
    ]);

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
    // 4c. Comma-safe CSV table editing (C4: quoted commas and empty headers preserved)
    await page.select(
      '#companion-editor-drawer [data-editor-field="new-element-type"]',
      "table",
    );
    await page.click(
      '#companion-editor-drawer [data-editor-action="add-element"]',
    );
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector(".reveal .slides > section.present table"),
      ),
    );
    await page.evaluate(() => {
      const headersInput = document.querySelector(
        '#companion-editor-drawer [data-element-field="headers"]',
      );
      headersInput.value = 'Metric, "Q1, 2026", , Notes';
      headersInput.dispatchEvent(new Event("input", { bubbles: true }));
      headersInput.dispatchEvent(new Event("change", { bubbles: true }));

      const rowsInput = document.querySelector(
        '#companion-editor-drawer [data-element-field="rows"]',
      );
      rowsInput.value = '"Alice, PhD", "Say ""hi""", , Ready';
      rowsInput.dispatchEvent(new Event("input", { bubbles: true }));
      rowsInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => {
      const slide =
        window.__presentationEditor.getStore().getState().canonicalDeck
          .presentation.slides[1];
      const table = slide.elements.find((el) => el.type === "table");
      return (
        table &&
        table.headers.length === 4 &&
        table.headers[1] === "Q1, 2026" &&
        table.headers[2] === "" &&
        table.rows[0][0] === "Alice, PhD" &&
        table.rows[0][1] === 'Say "hi"'
      );
    });

    await page.evaluate(() => window.Reveal.slide(0, 0, -1));
    await page.waitForFunction(() => window.Reveal.getIndices().h === 0);

    // 5b. Focusing a non-input button inside the drawer and pressing Space/ArrowRight/p/s does not leak to Reveal or app shortcuts (C6)
    await page.focus('#companion-editor-drawer [data-editor-tab="inspector"]');
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("p");
    await page.keyboard.press("s");
    await page.keyboard.press("?");
    const nonInputShortcutGuard = await page.evaluate(() => ({
      slideIndex: window.Reveal.getIndices().h,
      presentationMode: document.body.classList.contains("presentation-mode"),
      shortcutsOpen: Boolean(
        document
          .getElementById("shortcuts-overlay")
          ?.classList.contains("visible"),
      ),
      editorOpen: window.__presentationEditor.isOpen(),
    }));
    assert.equal(nonInputShortcutGuard.slideIndex, 0);
    assert.equal(nonInputShortcutGuard.presentationMode, false);
    assert.equal(nonInputShortcutGuard.shortcutsOpen, false);
    assert.equal(nonInputShortcutGuard.editorOpen, true);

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

    // Verify exporting .json is blocked while Raw JSON has errors (C2)
    await page.click(
      '#companion-editor-drawer [data-editor-action="download-json"]',
    );
    const blockedExportNotice = await page.evaluate(() => {
      const notice = document.querySelector(
        "#companion-editor-drawer [data-editor-notice]",
      );
      return { hidden: notice.hidden, text: notice.textContent };
    });
    assert.equal(blockedExportNotice.hidden, false);
    assert.match(blockedExportNotice.text, /Fix Raw JSON errors/i);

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
        document.querySelector("#companion-editor-drawer [data-editor-notice]")
          .hidden === true &&
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Raw JSON Updated",
    );

    // Round 2: Typing valid Raw JSON and immediately navigating to slide 1 flushes edit AND keeps Reveal + editor on slide 1
    await page.evaluate((sel) => {
      const store = window.__presentationEditor.getStore();
      const slide = structuredClone(
        store.getState().canonicalDeck.presentation.slides[0],
      );
      slide.elements[0].content = "# Pending Slide Nav Flush";
      const ta = document.querySelector(sel);
      ta.value = JSON.stringify(slide, null, 2);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      window.Reveal.slide(1, 0, -1);
    }, rawSelector);
    await page.waitForFunction(
      () =>
        window.Reveal.getIndices().h === 1 &&
        document
          .querySelector("#companion-editor-drawer [data-editor-raw-textarea]")
          .value.includes("Inserted Reorder Slide"),
    );
    const afterSlideNavFlush = await page.evaluate(() => ({
      revealIndex: window.Reveal.getIndices().h,
      activeSlideBtn: document.querySelector(
        '#companion-editor-drawer [data-editor-slide-select].is-active',
      )?.dataset?.editorSlideSelect,
      slide0Heading:
        window.__presentationEditor.getStore().getState().canonicalDeck
          .presentation.slides[0].elements[0].content,
    }));
    assert.equal(afterSlideNavFlush.revealIndex, 1);
    assert.equal(afterSlideNavFlush.activeSlideBtn, "1");
    assert.equal(afterSlideNavFlush.slide0Heading, "# Pending Slide Nav Flush");

    // Return to slide 0 and restore "# Raw JSON Updated" before next checks
    await page.evaluate(() => window.Reveal.slide(0, 0, -1));
    await page.waitForFunction(() => window.Reveal.getIndices().h === 0);
    await page.click('#companion-editor-drawer [data-editor-action="undo"]');
    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Raw JSON Updated",
    );

    // C8/T1: Typing valid Raw JSON and immediately switching scope / clicking Undo flushes the pending edit
    await page.evaluate((sel) => {
      const store = window.__presentationEditor.getStore();
      const slide = structuredClone(
        store.getState().canonicalDeck.presentation.slides[0],
      );
      slide.elements[0].content = "# Pending Scope Flush";
      const ta = document.querySelector(sel);
      ta.value = JSON.stringify(slide, null, 2);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, rawSelector);
    // Immediately switch scope to Full Deck before 250ms debounce fires
    await page.click('#companion-editor-drawer [data-raw-scope="deck"]');
    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Pending Scope Flush" &&
        document
          .querySelector("#companion-editor-drawer [data-editor-raw-textarea]")
          .value.includes("# Pending Scope Flush"),
    );

    // Immediately click Undo after a pending Raw JSON edit -> flushes then undoes cleanly back to "# Raw JSON Updated"
    await page.click('#companion-editor-drawer [data-raw-scope="slide"]');
    await page.evaluate((sel) => {
      const store = window.__presentationEditor.getStore();
      const slide = structuredClone(
        store.getState().canonicalDeck.presentation.slides[0],
      );
      slide.elements[0].content = "# Pending Undo Flush";
      const ta = document.querySelector(sel);
      ta.value = JSON.stringify(slide, null, 2);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, rawSelector);
    await page.click('#companion-editor-drawer [data-editor-action="undo"]');
    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Pending Scope Flush",
    );
    // Restore "# Raw JSON Updated" via one more Undo for export check below
    await page.click('#companion-editor-drawer [data-editor-action="undo"]');
    await page.waitForFunction(
      () =>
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

    // 9. C5: E -> O -> Escape closes Overview while keeping Editor open; second Escape closes Editor
    await page.evaluate(() => document.activeElement?.blur?.());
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
    assert.equal(
      await page.evaluate(() => window.__presentationEditor.isOpen()),
      true,
      "Escape with Overview open over Editor must close Overview and keep Editor open",
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !window.__presentationEditor.isOpen());
    assert.equal(
      await page.evaluate(() => Boolean(window.__presentationOverview.isOpen())),
      false,
    );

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
    const cdp = await page.createCDPSession();
    await cdp.send("Page.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: tempDir,
    });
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
    await page.waitForFunction(() => {
      const drawer = document.getElementById("companion-editor-drawer");
      return (
        window.__presentationEditor.isOpen() &&
        drawer &&
        drawer.getBoundingClientRect().right <= window.innerWidth + 1
      );
    });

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
        missingAssets: archiveResult.missingAssets,
        archiveBytes: Array.from(archiveResult.buffer),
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
    assert.deepEqual(afterHotReload.missingAssets, []);

    // T3: Inspect exported .apb ZIP contents directly
    const exportedZipBytes = Uint8Array.from(afterHotReload.archiveBytes);
    assert.ok(exportedZipBytes.byteLength > 0);
    const exportedZip = await JSZip.loadAsync(exportedZipBytes);
    const exportedPresentationText = await exportedZip
      .file("presentation.json")
      .async("string");
    assert.equal(exportedPresentationText.includes("blob:"), false);
    assert.equal(
      exportedPresentationText.includes("## Cached Image Still Crisp"),
      true,
    );
    const exportedDeck = JSON.parse(exportedPresentationText);
    assert.equal(validatePresentation(exportedDeck).valid, true);
    const exportedManifest = JSON.parse(
      await exportedZip.file("manifest.json").async("string"),
    );
    assert.equal(exportedManifest.assets.length, 3);
    for (const assetPath of exportedManifest.assets) {
      const assetEntry = exportedZip.file(assetPath);
      assert.ok(assetEntry, `Expected asset entry ${assetPath} in .apb ZIP`);
      const assetData = await assetEntry.async("uint8array");
      assert.ok(
        assetData.byteLength > 0,
        `Expected non-empty bytes for ${assetPath}`,
      );
    }

    // C1: Surface missingAssets warning on incomplete .apb export without marking deck saved
    await page.evaluate(() => {
      const store = window.__presentationEditor.getStore();
      store.applyMutation((deck) => {
        deck.presentation.slides[1].elements[1].src = "./assets/missing-photo.png";
        return deck;
      });
    });
    await page.click(
      '#companion-editor-drawer [data-editor-action="download-apb"]',
    );
    await page.waitForFunction(
      () => {
        const notice = document.querySelector(
          "#companion-editor-drawer [data-editor-notice]",
        );
        return (
          notice &&
          !notice.hidden &&
          notice.textContent.includes("missing-photo.png")
        );
      },
      { timeout: 10000 },
    );
    const missingAssetExportState = await page.evaluate(() => ({
      dirty: window.__presentationEditor.getStore().getState().dirty,
      isWarning: document
        .querySelector("#companion-editor-drawer [data-editor-notice]")
        .classList.contains("is-warning"),
    }));
    assert.equal(
      missingAssetExportState.dirty,
      true,
      "Incomplete .apb export with missingAssets must not call markSaved()",
    );
    assert.equal(missingAssetExportState.isWarning, true);

    assert.deepEqual(pageErrors, []);
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await serverInfo?.server?.httpServer?.closeAllConnections?.();
    await serverInfo?.server?.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Companion Editor preserves canonical asset paths and bundles .apb for present-served examples/image-demo.json", async (t) => {
  if (!chromeExecutablePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "apb-editor-present-seam-"));
  const browser = await puppeteer.launch({
    executablePath: chromeExecutablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  let session;
  try {
    session = await openPresentationPage(browser, "examples/image-demo.json");
    const { page, pageErrors, serverInfo } = session;

    const cdp = await page.createCDPSession();
    await cdp.send("Page.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: tempDir,
    });

    // Verify canonical endpoint exposes unrewritten JSON and raw->served asset map
    const canonicalUrl = new URL(
      "/__agentic__/canonical-presentation.json",
      serverInfo.presentationUrl,
    ).toString();
    const canonicalRes = await fetch(canonicalUrl, {
      headers: { connection: "close" },
    });
    assert.equal(canonicalRes.status, 200);
    const canonicalPayload = await canonicalRes.json();
    assert.equal(
      JSON.stringify(canonicalPayload.presentationData).includes("/__agentic__/"),
      false,
    );
    assert.match(
      canonicalPayload.assetUrlByPath["/examples/assets/sample-1.jpg"],
      /^\/__agentic__\/asset\/asset-\d+\/sample-1\.jpg$/,
    );

    // Open Companion Editor via 'E' and edit slide 1 text
    await page.keyboard.press("e");
    await page.waitForFunction(() => {
      const drawer = document.getElementById("companion-editor-drawer");
      return (
        window.__presentationEditor.isOpen() &&
        drawer &&
        drawer.getBoundingClientRect().right <= window.innerWidth + 1
      );
    });

    await page.evaluate(() => {
      const contentArea = document.querySelector(
        '#companion-editor-drawer [data-element-index="0"][data-element-field="content"]',
      );
      contentArea.value = "# Image Demo Edited Live";
      contentArea.dispatchEvent(new Event("input", { bubbles: true }));
      contentArea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Image Demo Edited Live",
    );

    // Navigate to slide 2 (single-centered-image) and verify live image still renders after hot-reload
    await page.evaluate(() => window.Reveal.slide(1, 0, -1));
    await page.waitForFunction(() => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    const verification = await page.evaluate(async () => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      const store = window.__presentationEditor.getStore();
      const jsonString = store.exportJsonString();
      const archiveResult = await store.exportArchiveBuffer();
      return {
        liveImgSrc: img.getAttribute("src"),
        naturalWidth: img.naturalWidth,
        jsonString,
        assetCount: archiveResult.assetCount,
        missingAssets: archiveResult.missingAssets,
        archiveBytes: Array.from(archiveResult.buffer),
      };
    });

    assert.ok(verification.naturalWidth > 0);
    assert.match(
      verification.liveImgSrc,
      /^\/__agentic__\/asset\/asset-\d+\/sample-1\.jpg$/,
    );
    assert.equal(
      verification.jsonString.includes("/__agentic__/"),
      false,
      "Exported canonical JSON must contain zero /__agentic__/ paths",
    );
    assert.equal(
      verification.jsonString.includes("/examples/assets/sample-1.jpg"),
      true,
      "Exported canonical JSON must preserve /examples/assets/sample-1.jpg",
    );
    const parsedJson = JSON.parse(verification.jsonString);
    assert.equal(validatePresentation(parsedJson).valid, true);
    assert.equal(
      parsedJson.presentation.slides[0].elements[0].content,
      "# Image Demo Edited Live",
    );

    assert.equal(verification.assetCount, 3);
    assert.deepEqual(verification.missingAssets, []);

    const zipBytes = Uint8Array.from(verification.archiveBytes);
    assert.ok(zipBytes.byteLength > 0);
    const zip = await JSZip.loadAsync(zipBytes);
    const zipPresentationText = await zip
      .file("presentation.json")
      .async("string");
    assert.equal(
      zipPresentationText.includes("/__agentic__/"),
      false,
      "Bundled presentation.json inside .apb must contain zero /__agentic__/ paths",
    );
    assert.equal(
      zipPresentationText.includes("# Image Demo Edited Live"),
      true,
    );
    assert.equal(validatePresentation(JSON.parse(zipPresentationText)).valid, true);
    const zipManifest = JSON.parse(await zip.file("manifest.json").async("string"));
    assert.equal(zipManifest.assets.length, 3);
    for (const assetPath of zipManifest.assets) {
      const entry = zip.file(assetPath);
      assert.ok(entry, `Expected asset entry ${assetPath} in .apb ZIP`);
      const data = await entry.async("uint8array");
      assert.ok(data.byteLength > 0, `Expected non-empty bytes for ${assetPath}`);
    }

    // Exercise the Download .apb button flow and verify clean completion (no missing-assets warning, marked saved)
    await page.click(
      '#companion-editor-drawer [data-editor-action="download-apb"]',
    );
    await page.waitForFunction(
      () => window.__presentationEditor.getStore().getState().dirty === false,
      { timeout: 10000 },
    );
    const noticeState = await page.evaluate(() => {
      const notice = document.querySelector(
        "#companion-editor-drawer [data-editor-notice]",
      );
      return { hidden: notice.hidden, text: notice.textContent };
    });
    assert.equal(noticeState.hidden, true);
    assert.deepEqual(pageErrors, []);
  } finally {
    await session?.cleanup();
    await browser.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Companion Editor preserves relative ./assets, branding logo, and slide background paths on present-served deck", async (t) => {
  if (!chromeExecutablePath) {
    t.skip("Chrome executable not available in this environment");
    return;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "apb-editor-present-relative-"));
  const assetsDir = join(tempDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  copyFileSync(
    resolve(REPO_ROOT, "examples/assets/sample-1.jpg"),
    join(assetsDir, "photo.jpg"),
  );
  copyFileSync(
    resolve(REPO_ROOT, "examples/assets/sample-2.jpg"),
    join(assetsDir, "logo.jpg"),
  );
  copyFileSync(
    resolve(REPO_ROOT, "examples/assets/sample-3.jpg"),
    join(assetsDir, "bg.jpg"),
  );

  const deckPath = join(tempDir, "deck.json");
  writeFileSync(
    deckPath,
    JSON.stringify(
      {
        presentation: {
          metadata: {
            title: "Relative Assets Deck",
            theme: "default",
            branding: {
              logo: {
                src: "./assets/logo.jpg",
                alt: "Brand Logo",
              },
            },
          },
          slides: [
            {
              id: "slide-1",
              layout: "single-column",
              background: "./assets/bg.jpg",
              elements: [
                {
                  type: "text",
                  content: "# Original Heading",
                  position: { area: "header" },
                },
                {
                  type: "image",
                  src: "./assets/photo.jpg",
                  alt: "Relative photo",
                  width: "60%",
                  position: { area: "content" },
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  let serverInfo;
  let browser;
  let page;
  try {
    serverInfo = await startLocalPresentationServer({
      host: "127.0.0.1",
      open: false,
      port: 0,
      presentationPath: deckPath,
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

    await page.keyboard.press("e");
    await page.waitForFunction(() => window.__presentationEditor.isOpen());

    await page.evaluate(() => {
      const contentArea = document.querySelector(
        '#companion-editor-drawer [data-element-index="0"][data-element-field="content"]',
      );
      contentArea.value = "# Edited Relative Deck";
      contentArea.dispatchEvent(new Event("input", { bubbles: true }));
      contentArea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await page.waitForFunction(
      () =>
        document.querySelector(".reveal .slides > section.present h1")
          ?.textContent === "Edited Relative Deck",
    );

    await page.waitForFunction(() => {
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      const logo = document.querySelector(".reveal .slides > section.present .slide-brand img");
      return Boolean(
        img &&
          img.complete &&
          img.naturalWidth > 0 &&
          logo &&
          logo.complete &&
          logo.naturalWidth > 0,
      );
    });

    const result = await page.evaluate(async () => {
      const store = window.__presentationEditor.getStore();
      const jsonString = store.exportJsonString();
      const archiveResult = await store.exportArchiveBuffer();
      const img = document.querySelector(
        ".reveal .slides > section.present .image-element img",
      );
      const logo = document.querySelector(".reveal .slides > section.present .slide-brand img");
      const section = document.querySelector(
        ".reveal .slides > section.present",
      );
      return {
        jsonString,
        imgNaturalWidth: img.naturalWidth,
        logoNaturalWidth: logo.naturalWidth,
        renderedBgAttr:
          section.getAttribute("data-background") ||
          section.getAttribute("data-background-image") ||
          "",
        assetCount: archiveResult.assetCount,
        missingAssets: archiveResult.missingAssets,
        archiveBytes: Array.from(archiveResult.buffer),
      };
    });

    assert.ok(result.imgNaturalWidth > 0);
    assert.ok(result.logoNaturalWidth > 0);
    assert.match(result.renderedBgAttr, /^\/__agentic__\/asset\/asset-\d+\/bg\.jpg$/);
    assert.equal(result.jsonString.includes("/__agentic__/"), false);
    assert.equal(result.jsonString.includes("./assets/photo.jpg"), true);
    assert.equal(result.jsonString.includes("./assets/logo.jpg"), true);
    assert.equal(result.jsonString.includes("./assets/bg.jpg"), true);
    assert.equal(result.assetCount, 3);
    assert.deepEqual(result.missingAssets, []);

    const zip = await JSZip.loadAsync(Uint8Array.from(result.archiveBytes));
    const zipPresentationText = await zip
      .file("presentation.json")
      .async("string");
    assert.equal(zipPresentationText.includes("/__agentic__/"), false);
    const zipManifest = JSON.parse(
      await zip.file("manifest.json").async("string"),
    );
    assert.equal(zipManifest.assets.length, 3);
    for (const assetPath of zipManifest.assets) {
      const data = await zip.file(assetPath).async("uint8array");
      assert.ok(data.byteLength > 0);
    }

    assert.deepEqual(pageErrors, []);
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await serverInfo?.server?.httpServer?.closeAllConnections?.();
    await serverInfo?.server?.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  }
});
