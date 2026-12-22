import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import puppeteer from "puppeteer-core";
import {
  computeThumbnailScale,
  deriveOverviewSlideTitle,
  namespaceSvgIds,
  resolveSlideBackgroundStyle,
} from "../src/utils/slide-overview.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";
import { startLocalPresentationServer } from "../src/utils/local-presentation-server.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("deriveOverviewSlideTitle follows slide.title -> heading -> text -> Slide N fallback order", () => {
  const dom = new JSDOM(`
    <section id="s1" data-slide-title="Explicit Attr Title">
      <h1>Heading Ignored</h1>
      <div class="text-element"><p>Body text</p></div>
    </section>
    <section id="s2">
      <h2>   Section   Heading  </h2>
      <div class="text-element"><p>Body text</p></div>
    </section>
    <section id="s3">
      <div class="text-element"><p>First plain text line</p></div>
    </section>
    <section id="s4"></section>
  `);
  const sections = dom.window.document.querySelectorAll("section");

  // 1. data-slide-title takes precedence over heading and slideData.title
  assert.equal(
    deriveOverviewSlideTitle(sections[0], 0, { title: "Data Title" }),
    "Explicit Attr Title",
  );

  // 2. slideData.title takes precedence over DOM heading when data-slide-title is absent
  assert.equal(
    deriveOverviewSlideTitle(sections[1], 1, { title: "Slide Data Title" }),
    "Slide Data Title",
  );

  // 3. First heading in section when neither data-slide-title nor slide.title is set
  assert.equal(deriveOverviewSlideTitle(sections[1], 1, {}), "Section Heading");

  // 4. First text element when no heading is present
  assert.equal(
    deriveOverviewSlideTitle(sections[2], 2, {}),
    "First plain text line",
  );

  // 5. Fallback to "Slide N" (1-indexed) when slide has no title or text
  assert.equal(deriveOverviewSlideTitle(sections[3], 3, {}), "Slide 4");

  // 6. Works with plain slideData objects without a DOM section
  assert.equal(
    deriveOverviewSlideTitle(
      {
        elements: [{ type: "text", content: "## Markdown Heading\nMore copy" }],
      },
      4,
    ),
    "Markdown Heading",
  );
  assert.equal(deriveOverviewSlideTitle(null, 6, null), "Slide 7");
});

test("computeThumbnailScale computes exact scales for 16:9 and 4:3 slides", () => {
  // 16:9 (1920x1080)
  assert.ok(Math.abs(computeThumbnailScale(320, 1920) - 320 / 1920) < 1e-9);
  assert.ok(Math.abs(computeThumbnailScale(384, 1920, 216, 1080) - 0.2) < 1e-9);
  // Bounded by height when viewport is wider than 16:9
  assert.ok(Math.abs(computeThumbnailScale(400, 1920, 108, 1080) - 0.1) < 1e-9);

  // 4:3 (1024x768)
  assert.ok(Math.abs(computeThumbnailScale(320, 1024) - 0.3125) < 1e-9);
  assert.ok(Math.abs(computeThumbnailScale(256, 1024, 192, 768) - 0.25) < 1e-9);

  // Invalid / non-positive dimensions safely return 0
  assert.equal(computeThumbnailScale(0, 1920), 0);
  assert.equal(computeThumbnailScale(-100, 1920), 0);
  assert.equal(computeThumbnailScale(320, 0), 0);
  assert.equal(computeThumbnailScale(Number.NaN, 1920), 0);
});

test("namespaceSvgIds rewrites all SVG IDs, references, and inline style rules without duplicates", () => {
  const dom = new JSDOM(`
    <div id="host">
      <div id="source">
        <svg id="mermaid-1" aria-labelledby="title-1 desc-1" xmlns:xlink="http://www.w3.org/1999/xlink">
          <style>
            #mermaid-1 .node { fill: url(#grad-1); }
            #abc { stroke: #abc; }
            @media screen {
              #abc:hover { fill: #abc; }
            }
            #node1 { stroke: #111; }
            #node10 { stroke: #222; }
          </style>
          <title id="title-1">Architecture</title>
          <desc id="desc-1">Flowchart</desc>
          <defs>
            <marker id="arrow-end"></marker>
            <clipPath id="clip-box"></clipPath>
            <filter id="drop-shadow"></filter>
            <linearGradient id="grad-1"></linearGradient>
            <symbol id="icon-a"></symbol>
            <symbol id="icon-b"></symbol>
          </defs>
          <g id="abc"></g>
          <path id="node1" marker-end="url(#arrow-end)" clip-path="url(#clip-box)" filter="url(#drop-shadow)" fill="url(#grad-1)" />
          <path id="node10" style="marker-end: url('#arrow-end');" />
          <use href="#icon-a" />
          <use xlink:href="#icon-b" />
        </svg>
      </div>
      <div id="clone"></div>
    </div>
  `);

  const doc = dom.window.document;
  const source = doc.getElementById("source");
  const cloneHost = doc.getElementById("clone");
  const clonedSvg = source.querySelector("svg").cloneNode(true);
  cloneHost.appendChild(clonedSvg);

  const mapped = namespaceSvgIds(cloneHost, "ov-2-");
  assert.ok(mapped.size >= 10);

  // Verify every ID across the entire document is unique (zero duplicates with source)
  const allIds = Array.from(doc.querySelectorAll("[id]")).map((el) =>
    el.getAttribute("id"),
  );
  assert.equal(new Set(allIds).size, allIds.length);

  // Verify SVG root and aria-labelledby
  assert.equal(clonedSvg.getAttribute("id"), "ov-2-mermaid-1");
  assert.equal(
    clonedSvg.getAttribute("aria-labelledby"),
    "ov-2-title-1 ov-2-desc-1",
  );

  // Verify url(#...) attribute rewrites
  const path1 = clonedSvg.querySelector("#ov-2-node1");
  assert.ok(path1);
  assert.equal(path1.getAttribute("marker-end"), "url(#ov-2-arrow-end)");
  assert.equal(path1.getAttribute("clip-path"), "url(#ov-2-clip-box)");
  assert.equal(path1.getAttribute("filter"), "url(#ov-2-drop-shadow)");
  assert.equal(path1.getAttribute("fill"), "url(#ov-2-grad-1)");

  // Verify inline style attribute url('#...') rewrite and prefix-safe node10 ID
  const path10 = clonedSvg.querySelector("#ov-2-node10");
  assert.ok(path10);
  assert.equal(
    path10.getAttribute("style"),
    "marker-end: url('#ov-2-arrow-end');",
  );

  // Verify href and xlink:href
  const uses = clonedSvg.querySelectorAll("use");
  assert.equal(uses[0].getAttribute("href"), "#ov-2-icon-a");
  assert.equal(uses[1].getAttribute("xlink:href"), "#ov-2-icon-b");

  // Verify inline <style> textContent rewriting (including #node1 vs #node10 and hex colors)
  const styleText = clonedSvg.querySelector("style").textContent;
  assert.match(styleText, /#ov-2-mermaid-1\s+\.node/);
  assert.match(styleText, /url\(#ov-2-grad-1\)/);
  assert.match(styleText, /#ov-2-abc\s*\{\s*stroke:\s*#abc;\s*\}/);
  assert.match(styleText, /#ov-2-abc:hover\s*\{\s*fill:\s*#abc;\s*\}/);
  assert.match(styleText, /#ov-2-node1\s*\{/);
  assert.match(styleText, /#ov-2-node10\s*\{/);
  assert.doesNotMatch(styleText, /#ov-2-node10\b.*#ov-2-node1\b/);
  // Hex colors must not be corrupted even when an SVG element has id="abc"
  assert.match(styleText, /stroke:\s*#111;/);
  assert.match(styleText, /stroke:\s*#222;/);
  assert.ok(clonedSvg.querySelector("#ov-2-abc"));

  // Source SVG remains completely untouched
  assert.equal(source.querySelector("svg").getAttribute("id"), "mermaid-1");
});

test("resolveSlideBackgroundStyle handles hex colors, image paths, gradients, and empty fallback", () => {
  // Hex color
  assert.deepEqual(resolveSlideBackgroundStyle("#0f172a"), {
    backgroundColor: "#0f172a",
    backgroundImage: "",
    backgroundSize: "",
    backgroundPosition: "",
    backgroundRepeat: "",
  });

  // Image path
  assert.deepEqual(
    resolveSlideBackgroundStyle("/examples/assets/sample-1.jpg"),
    {
      backgroundColor: "var(--theme-background, #ffffff)",
      backgroundImage: 'url("/examples/assets/sample-1.jpg")',
      backgroundSize: "cover",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    },
  );

  // Empty fallback
  assert.deepEqual(resolveSlideBackgroundStyle(""), {
    backgroundColor: "var(--theme-background, #ffffff)",
    backgroundImage: "",
    backgroundSize: "",
    backgroundPosition: "",
    backgroundRepeat: "",
  });
  assert.deepEqual(resolveSlideBackgroundStyle(null, "#112233"), {
    backgroundColor: "#112233",
    backgroundImage: "",
    backgroundSize: "",
    backgroundPosition: "",
    backgroundRepeat: "",
  });

  // Gradient
  const grad = "linear-gradient(135deg, #0f172a, #1e293b)";
  assert.equal(resolveSlideBackgroundStyle(grad).backgroundImage, grad);
});

// Browser regression tests (auto-skip only if Chrome is unavailable in headless CI)
let chromeExecutablePath = null;
try {
  chromeExecutablePath = resolveChromeExecutablePath();
} catch {
  chromeExecutablePath = null;
}

async function openPresentationInBrowser(browser, relativeDeckPath) {
  const presentationPath = resolve(REPO_ROOT, relativeDeckPath);
  const serverInfo = await startLocalPresentationServer({
    host: "127.0.0.1",
    open: false,
    port: 0,
    presentationPath,
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });

  try {
    await page.goto(serverInfo.presentationUrl, {
      waitUntil: "networkidle0",
      timeout: 30000,
    });
    await page.waitForFunction(
      () =>
        Boolean(window.Reveal) &&
        typeof window.Reveal.isReady === "function" &&
        window.Reveal.isReady() &&
        Boolean(window.__presentationOverview),
      { timeout: 15000 },
    );
    return { page, serverInfo };
  } catch (error) {
    await page.close().catch(() => {});
    await serverInfo.server.close().catch(() => {});
    throw error;
  }
}

test(
  "browser regression: slide overview grid, image integrity, and Escape modal/pause precedence",
  { skip: !chromeExecutablePath && "No local Chrome executable found" },
  async (t) => {
    const browser = await puppeteer.launch({
      executablePath: chromeExecutablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    try {
      await t.test(
        "week-01-course.json: Escape opens all 27 thumbnails cleanly and clicking card 3 navigates to slide 2",
        async () => {
          const { page, serverInfo } = await openPresentationInBrowser(
            browser,
            "examples/week-01-course.json",
          );

          try {
            const totalSlides = await page.evaluate(() =>
              window.Reveal.getTotalSlides(),
            );
            assert.equal(totalSlides, 27);

            await page.keyboard.press("Escape");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible") &&
                document.querySelectorAll(
                  "#slide-overview-overlay .overview-card",
                ).length === 27,
              { timeout: 5000 },
            );

            // Allow one animation frame for ResizeObserver/scale sync
            await page.evaluate(
              () =>
                new Promise((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(r)),
                ),
            );

            const metrics = await page.evaluate(() => {
              const overlay = document.getElementById("slide-overview-overlay");
              const cards = Array.from(
                overlay.querySelectorAll(".overview-card"),
              );
              const viewportWidth = window.innerWidth;
              const expectedRatio = 16 / 9;
              const activeEl = document.activeElement;
              const currentCard = overlay.querySelector(
                ".overview-card.is-current",
              );
              const stages = Array.from(
                overlay.querySelectorAll(".overview-thumb-stage"),
              );
              const revealEl = document.querySelector("body > .reveal");

              return {
                overviewOpenAttr: document.body.dataset.overviewOpen,
                revealOverviewActive: Boolean(window.Reveal.isOverview?.()),
                revealInertWhileOpen: Boolean(revealEl?.inert),
                initialFocusIsCurrentCard: activeEl === currentCard,
                allStagesInertAndHidden: stages.every(
                  (stage) =>
                    stage.inert === true &&
                    stage.getAttribute("aria-hidden") === "true",
                ),
                cardCount: cards.length,
                viewportWidth,
                cards: cards.map((card, index) => {
                  const cardRect = card.getBoundingClientRect();
                  const thumbViewport = card.querySelector(
                    ".overview-thumb-viewport",
                  );
                  const thumbStage = card.querySelector(
                    ".overview-thumb-stage",
                  );
                  const thumbRect = thumbViewport.getBoundingClientRect();
                  const stageRect = thumbStage.getBoundingClientRect();
                  const scaleVal = Number.parseFloat(
                    getComputedStyle(thumbViewport).getPropertyValue(
                      "--overview-thumb-scale",
                    ),
                  );
                  const expectedHeight = thumbRect.width / expectedRatio;
                  return {
                    index,
                    left: cardRect.left,
                    right: cardRect.right,
                    thumbWidth: thumbRect.width,
                    thumbHeight: thumbRect.height,
                    stageWidthDiff: Math.abs(stageRect.width - thumbRect.width),
                    stageHeightDiff: Math.abs(
                      stageRect.height - thumbRect.height,
                    ),
                    heightDiff: Math.abs(thumbRect.height - expectedHeight),
                    scaleVal,
                    title: card.querySelector(".overview-card-title")
                      ?.textContent,
                  };
                }),
              };
            });

            assert.equal(metrics.overviewOpenAttr, "true");
            assert.equal(metrics.revealOverviewActive, false);
            assert.equal(metrics.revealInertWhileOpen, true);
            assert.equal(
              metrics.initialFocusIsCurrentCard,
              true,
              "Opening overview focuses the .is-current card immediately",
            );
            assert.equal(
              metrics.allStagesInertAndHidden,
              true,
              "All thumbnail stages are inert and aria-hidden",
            );
            assert.equal(metrics.cardCount, 27);

            for (const card of metrics.cards) {
              assert.ok(
                card.thumbWidth > 100 && card.thumbHeight > 50,
                `Card ${card.index} has positive dimensions (${card.thumbWidth}x${card.thumbHeight})`,
              );
              assert.ok(
                card.heightDiff <= 2,
                `Card ${card.index} matches 16:9 aspect ratio within 2px (diff=${card.heightDiff})`,
              );
              assert.ok(
                card.stageWidthDiff <= 2 && card.stageHeightDiff <= 2,
                `Card ${card.index} stage matches viewport within 2px (dw=${card.stageWidthDiff}, dh=${card.stageHeightDiff})`,
              );
              assert.ok(
                Number.isFinite(card.scaleVal) && card.scaleVal > 0,
                `Card ${card.index} has positive --overview-thumb-scale (${card.scaleVal})`,
              );
              assert.ok(
                card.left >= -1 && card.right <= metrics.viewportWidth + 1,
                `Card ${card.index} does not overflow viewport horizontally (left=${card.left}, right=${card.right}, vw=${metrics.viewportWidth})`,
              );
              assert.ok(
                card.title && card.title.trim().length > 0,
                `Card ${card.index} has a non-empty title`,
              );
            }

            // Default-deny key isolation: p, v, H, ',', '?' must not leak while overview is open
            const modeBeforeKeys = await page.evaluate(
              () => window.__presentationMode.enabled,
            );
            for (const leakedKey of ["p", "v", "H", ",", "?"]) {
              await page.keyboard.press(leakedKey);
            }
            const afterLeakKeys = await page.evaluate(() => ({
              modeEnabled: window.__presentationMode.enabled,
              isPaused: window.Reveal.isPaused(),
              indexh: window.Reveal.getIndices().h,
              settingsVisible: document
                .getElementById("settings-panel")
                ?.classList.contains("visible"),
              shortcutsVisible: document
                .getElementById("shortcuts-overlay")
                ?.classList.contains("visible"),
              overviewVisible: document
                .getElementById("slide-overview-overlay")
                ?.classList.contains("visible"),
            }));
            assert.equal(afterLeakKeys.modeEnabled, modeBeforeKeys);
            assert.equal(afterLeakKeys.isPaused, false);
            assert.equal(afterLeakKeys.indexh, 0);
            assert.equal(afterLeakKeys.settingsVisible, false);
            assert.equal(afterLeakKeys.shortcutsVisible, false);
            assert.equal(afterLeakKeys.overviewVisible, true);

            // Focus containment: Tab and Shift+Tab stay inside #slide-overview-overlay and skip inert stages
            await page.keyboard.down("Shift");
            await page.keyboard.press("Tab");
            await page.keyboard.up("Shift");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.classList.contains(
                  "overview-close-btn",
                ),
              ),
              true,
              "Shift+Tab from card 0 moves focus to close button",
            );

            await page.keyboard.down("Shift");
            await page.keyboard.press("Tab");
            await page.keyboard.up("Shift");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.getAttribute("data-slide-index"),
              ),
              "26",
              "Shift+Tab from close button wraps to last card",
            );

            await page.keyboard.press("Tab");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.classList.contains(
                  "overview-close-btn",
                ),
              ),
              true,
              "Tab from last card wraps to close button",
            );

            await page.keyboard.press("Tab");
            assert.equal(
              await page
                .evaluate(() => {
                  const active = document.activeElement;
                  return {
                    insideOverlay: Boolean(
                      document
                        .getElementById("slide-overview-overlay")
                        ?.contains(active),
                    ),
                    insideStage: Boolean(
                      active?.closest?.(".overview-thumb-stage"),
                    ),
                    slideIndex: active?.getAttribute?.("data-slide-index"),
                  };
                })
                .then(
                  (info) =>
                    info.insideOverlay &&
                    !info.insideStage &&
                    info.slideIndex === "0",
                ),
              true,
              "Tab from close button moves to card 0 without entering inert stage",
            );

            // Space on Close button closes overview without advancing hidden Reveal deck
            await page.focus("#slide-overview-overlay .overview-close-btn");
            await page.keyboard.press("Space");
            await page.waitForFunction(
              () =>
                !document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            const afterSpaceClose = await page.evaluate(() => ({
              indexh: window.Reveal.getIndices().h,
              revealInert: Boolean(
                document.querySelector("body > .reveal")?.inert,
              ),
            }));
            assert.equal(afterSpaceClose.indexh, 0);
            assert.equal(afterSpaceClose.revealInert, false);

            // Re-open via Escape and click slide card 3 (0-based index 2)
            await page.keyboard.press("Escape");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.click(
              '#slide-overview-overlay .overview-card[data-slide-index="2"]',
            );
            await page.waitForFunction(
              () =>
                !document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );

            const afterClick = await page.evaluate(() => ({
              indexh: window.Reveal.getIndices().h,
              remainingCards: document.querySelectorAll(
                "#slide-overview-overlay .overview-card",
              ).length,
              overviewOpenAttr: document.body.dataset.overviewOpen || null,
            }));

            assert.equal(afterClick.indexh, 2);
            assert.equal(afterClick.remainingCards, 0);
            assert.equal(afterClick.overviewOpenAttr, null);

            // Keyboard grid navigation: O opens focused on card 2, ArrowDown/ArrowUp/Home/End/ArrowRight/Enter
            await page.keyboard.press("o");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.getAttribute("data-slide-index"),
              ),
              "2",
            );

            await page.keyboard.press("ArrowDown");
            const downIndex = await page.evaluate(() =>
              Number(document.activeElement?.getAttribute("data-slide-index")),
            );
            assert.ok(
              downIndex > 2,
              `ArrowDown moved to next row (index=${downIndex})`,
            );

            await page.keyboard.press("ArrowUp");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.getAttribute("data-slide-index"),
              ),
              "2",
              "ArrowUp returned to card 2",
            );

            await page.keyboard.press("End");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.getAttribute("data-slide-index"),
              ),
              "26",
              "End jumped to last card",
            );

            await page.keyboard.press("Home");
            assert.equal(
              await page.evaluate(() =>
                document.activeElement?.getAttribute("data-slide-index"),
              ),
              "0",
              "Home jumped to first card",
            );

            // Click close button directly
            await page.click("#slide-overview-overlay .overview-close-btn");
            await page.waitForFunction(
              () =>
                !document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            assert.equal(
              await page.evaluate(() => window.Reveal.getIndices().h),
              2,
              "Close button click closes without changing slide",
            );

            // Re-open with O, ArrowRight -> Enter navigates to slide 3
            await page.keyboard.press("o");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.keyboard.press("ArrowRight");
            await page.keyboard.press("Enter");
            await page.waitForFunction(
              () =>
                !document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            assert.equal(
              await page.evaluate(() => window.Reveal.getIndices().h),
              3,
            );

            // Settings Escape regression: focusing a radio or checkbox in #settings-panel and pressing Escape closes it
            await page.keyboard.press(",");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("settings-panel")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.focus('#settings-panel input[name="presentation-mode"]');
            await page.keyboard.press("Escape");
            const afterSettingsRadioEscape = await page.evaluate(() => ({
              settingsVisible: document
                .getElementById("settings-panel")
                ?.classList.contains("visible"),
              overviewVisible: document
                .getElementById("slide-overview-overlay")
                ?.classList.contains("visible"),
            }));
            assert.equal(afterSettingsRadioEscape.settingsVisible, false);
            assert.equal(afterSettingsRadioEscape.overviewVisible, false);

            await page.keyboard.press(",");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("settings-panel")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.focus("#settings-warnings-toggle");
            await page.keyboard.press("Escape");
            const afterSettingsCheckboxEscape = await page.evaluate(() => ({
              settingsVisible: document
                .getElementById("settings-panel")
                ?.classList.contains("visible"),
              overviewVisible: document
                .getElementById("slide-overview-overlay")
                ?.classList.contains("visible"),
            }));
            assert.equal(afterSettingsCheckboxEscape.settingsVisible, false);
            assert.equal(afterSettingsCheckboxEscape.overviewVisible, false);

            // Editable-target guard: typing 'o' in a text input must not open overview
            await page.evaluate(() => {
              const input = document.createElement("input");
              input.id = "test-editable-input";
              input.type = "text";
              document.body.appendChild(input);
              input.focus();
            });
            await page.keyboard.press("o");
            const afterTextInputO = await page.evaluate(() => {
              const input = document.getElementById("test-editable-input");
              const val = input.value;
              input.remove();
              return {
                val,
                overviewVisible: document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              };
            });
            assert.equal(afterTextInputO.val, "o");
            assert.equal(afterTextInputO.overviewVisible, false);

            // Modal precedence: open #shortcuts-overlay via '?' then Escape
            await page.keyboard.press("?");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("shortcuts-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.keyboard.press("Escape");

            const afterShortcutsEscape = await page.evaluate(() => ({
              shortcutsVisible: document
                .getElementById("shortcuts-overlay")
                ?.classList.contains("visible"),
              overviewVisible: document
                .getElementById("slide-overview-overlay")
                ?.classList.contains("visible"),
            }));
            assert.equal(afterShortcutsEscape.shortcutsVisible, false);
            assert.equal(afterShortcutsEscape.overviewVisible, false);

            // Blackout pause precedence: press 'b' then Escape
            await page.keyboard.press("b");
            await page.waitForFunction(
              () => window.Reveal.isPaused() === true,
              {
                timeout: 5000,
              },
            );
            await page.keyboard.press("Escape");

            const afterPauseEscape = await page.evaluate(() => ({
              isPaused: window.Reveal.isPaused(),
              overviewVisible: document
                .getElementById("slide-overview-overlay")
                ?.classList.contains("visible"),
            }));
            assert.equal(afterPauseEscape.isPaused, false);
            assert.equal(afterPauseEscape.overviewVisible, false);
          } finally {
            await page.close();
            await serverInfo.server.close();
          }
        },
      );

      await t.test(
        "image-demo.json: Escape shows all 5 slides with loaded images and zero 160x180 collapse",
        async () => {
          const { page, serverInfo } = await openPresentationInBrowser(
            browser,
            "examples/image-demo.json",
          );

          try {
            await page.keyboard.press("Escape");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible") &&
                document.querySelectorAll(
                  "#slide-overview-overlay .overview-card",
                ).length === 5,
              { timeout: 5000 },
            );

            // Wait for all images inside overview cards to finish loading
            await page.waitForFunction(
              () => {
                const imgs = Array.from(
                  document.querySelectorAll(
                    "#slide-overview-overlay .overview-card img",
                  ),
                );
                return (
                  imgs.length >= 5 &&
                  imgs.every((img) => img.complete && img.naturalWidth > 0)
                );
              },
              { timeout: 10000 },
            );

            const imageReport = await page.evaluate(() => {
              const cards = Array.from(
                document.querySelectorAll(
                  "#slide-overview-overlay .overview-card",
                ),
              );
              const stageFit = cards.map((card, index) => {
                const viewport = card.querySelector(".overview-thumb-viewport");
                const stage = card.querySelector(".overview-thumb-stage");
                const vRect = viewport.getBoundingClientRect();
                const sRect = stage.getBoundingClientRect();
                return {
                  index,
                  widthDiff: Math.abs(sRect.width - vRect.width),
                  heightDiff: Math.abs(sRect.height - vRect.height),
                };
              });
              const overviewImages = Array.from(
                document.querySelectorAll(
                  "#slide-overview-overlay .overview-card .image-element img",
                ),
              ).map((img) => {
                const frame = img.closest(".image-frame");
                const rect = img.getBoundingClientRect();
                return {
                  src: img.getAttribute("src"),
                  naturalWidth: img.naturalWidth,
                  naturalHeight: img.naturalHeight,
                  inlineWidth: img.style.width,
                  inlineHeight: img.style.height,
                  frameInlineWidth: frame?.style.width || "",
                  frameInlineHeight: frame?.style.height || "",
                  renderedWidth: rect.width,
                  renderedHeight: rect.height,
                };
              });

              const sourceImages = Array.from(
                document.querySelectorAll(
                  "body > .reveal .slides > section .image-element img",
                ),
              ).map((img) => {
                const frame = img.closest(".image-frame");
                return {
                  inlineWidth: img.style.width,
                  inlineHeight: img.style.height,
                  frameInlineWidth: frame?.style.width || "",
                  frameInlineHeight: frame?.style.height || "",
                };
              });

              return {
                cardCount: cards.length,
                stageFit,
                overviewImages,
                sourceImages,
              };
            });

            assert.equal(imageReport.cardCount, 5);
            assert.ok(imageReport.overviewImages.length >= 5);
            assert.ok(
              imageReport.sourceImages.length >= 5,
              "Source slide images must be non-empty",
            );

            for (const fit of imageReport.stageFit) {
              assert.ok(
                fit.widthDiff <= 2 && fit.heightDiff <= 2,
                `Thumbnail stage ${fit.index} matches viewport within 2px (dw=${fit.widthDiff}, dh=${fit.heightDiff})`,
              );
            }

            for (const img of imageReport.overviewImages) {
              assert.ok(
                img.naturalWidth > 0 && img.naturalHeight > 0,
                `Overview image ${img.src} loaded (${img.naturalWidth}x${img.naturalHeight})`,
              );
              assert.notEqual(
                img.inlineWidth,
                "160px",
                `Overview image ${img.src} has no 160px collapse`,
              );
              assert.notEqual(
                img.frameInlineWidth,
                "160px",
                `Overview frame for ${img.src} has no 160px collapse`,
              );
              assert.notEqual(
                img.frameInlineHeight,
                "180px",
                `Overview frame for ${img.src} has no 180px collapse`,
              );
              assert.ok(
                img.renderedWidth > 10 && img.renderedHeight > 10,
                `Overview image ${img.src} renders visibly (${img.renderedWidth}x${img.renderedHeight})`,
              );
            }

            for (const srcImg of imageReport.sourceImages) {
              assert.notEqual(srcImg.inlineWidth, "160px");
              assert.notEqual(srcImg.frameInlineWidth, "160px");
              assert.notEqual(srcImg.frameInlineHeight, "180px");
            }

            // Close overview, visit all 5 slides so every image is responsively sized,
            // then verify hidden slide 1 retains its sized dimensions before & after opening overview.
            await page.keyboard.press("Escape");
            await page.waitForFunction(
              () =>
                !document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );

            let slide1SizedDims = null;
            for (let slideIdx = 0; slideIdx < 5; slideIdx += 1) {
              await page.evaluate((idx) => window.Reveal.slide(idx), slideIdx);
              await page.waitForFunction(
                (idx) => {
                  const sections = document.querySelectorAll(
                    "body > .reveal .slides > section",
                  );
                  const section = sections[idx];
                  const figures = Array.from(
                    section.querySelectorAll(".image-element"),
                  );
                  return figures.every(
                    (fig) => fig.dataset.responsiveSized === "true",
                  );
                },
                { timeout: 10000 },
                slideIdx,
              );

              if (slideIdx === 1) {
                slide1SizedDims = await page.evaluate(() => {
                  const section = document.querySelectorAll(
                    "body > .reveal .slides > section",
                  )[1];
                  const frame = section.querySelector(".image-frame");
                  const img = section.querySelector(".image-element img");
                  return {
                    frameWidth: Number.parseFloat(frame.style.width),
                    frameHeight: Number.parseFloat(frame.style.height),
                    imgWidth: Number.parseFloat(img.style.width),
                    imgHeight: Number.parseFloat(img.style.height),
                  };
                });
              }
            }

            assert.ok(
              slide1SizedDims.frameWidth > 200 &&
                slide1SizedDims.frameHeight > 200,
              `Visited slide 1 sized properly (${slide1SizedDims.frameWidth}x${slide1SizedDims.frameHeight})`,
            );

            // Currently on slide 4 -> slide 1 is hidden. Wait 2 rAFs for layout audit to run,
            // then assert hidden slide 1 did NOT collapse to 160x180 / 160x120.
            await page.evaluate(
              () =>
                new Promise((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(r)),
                ),
            );
            const hiddenSlide1BeforeOverview = await page.evaluate(() => {
              const section = document.querySelectorAll(
                "body > .reveal .slides > section",
              )[1];
              const frame = section.querySelector(".image-frame");
              const img = section.querySelector(".image-element img");
              return {
                frameWidth: Number.parseFloat(frame.style.width),
                frameHeight: Number.parseFloat(frame.style.height),
                imgWidth: Number.parseFloat(img.style.width),
                imgHeight: Number.parseFloat(img.style.height),
              };
            });
            assert.deepEqual(hiddenSlide1BeforeOverview, slide1SizedDims);

            // Open overview while slide 1 is hidden and verify both source & cloned slide 1 keep their sized dims
            await page.keyboard.press("Escape");
            await page.waitForFunction(
              () =>
                document
                  .getElementById("slide-overview-overlay")
                  ?.classList.contains("visible"),
              { timeout: 5000 },
            );
            await page.evaluate(
              () =>
                new Promise((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(r)),
                ),
            );

            const slide1DuringOverview = await page.evaluate(() => {
              const srcSection = document.querySelectorAll(
                "body > .reveal .slides > section",
              )[1];
              const srcFrame = srcSection.querySelector(".image-frame");
              const srcImg = srcSection.querySelector(".image-element img");

              const card1 = document.querySelector(
                '#slide-overview-overlay .overview-card[data-slide-index="1"]',
              );
              const cloneFrame = card1.querySelector(".image-frame");
              const cloneImg = card1.querySelector(".image-element img");
              const vRect = card1
                .querySelector(".overview-thumb-viewport")
                .getBoundingClientRect();
              const sRect = card1
                .querySelector(".overview-thumb-stage")
                .getBoundingClientRect();

              return {
                source: {
                  frameWidth: Number.parseFloat(srcFrame.style.width),
                  frameHeight: Number.parseFloat(srcFrame.style.height),
                  imgWidth: Number.parseFloat(srcImg.style.width),
                  imgHeight: Number.parseFloat(srcImg.style.height),
                },
                clone: {
                  frameWidth: Number.parseFloat(cloneFrame.style.width),
                  frameHeight: Number.parseFloat(cloneFrame.style.height),
                  imgWidth: Number.parseFloat(cloneImg.style.width),
                  imgHeight: Number.parseFloat(cloneImg.style.height),
                },
                stageWidthDiff: Math.abs(sRect.width - vRect.width),
                stageHeightDiff: Math.abs(sRect.height - vRect.height),
              };
            });

            assert.deepEqual(slide1DuringOverview.source, slide1SizedDims);
            assert.deepEqual(slide1DuringOverview.clone, slide1SizedDims);
            assert.ok(
              slide1DuringOverview.stageWidthDiff <= 2 &&
                slide1DuringOverview.stageHeightDiff <= 2,
              `Card 1 stage matches viewport within 2px during overview`,
            );
          } finally {
            await page.close();
            await serverInfo.server.close();
          }
        },
      );
    } finally {
      await browser.close();
    }
  },
);
