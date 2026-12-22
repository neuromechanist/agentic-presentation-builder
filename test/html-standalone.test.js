import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import puppeteer from "puppeteer-core";
import { exportPresentation } from "../src/export/index.js";
import {
  buildStandaloneHtml,
  exportPresentationToHtml,
} from "../src/export/html-standalone.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

let chromeExecutablePath = null;
try {
  chromeExecutablePath = resolveChromeExecutablePath();
} catch {
  chromeExecutablePath = null;
}

test("exportPresentationToHtml exports examples/hello-world.json as a single offline HTML file", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-hello-"));
  const outputPath = join(tempDir, "hello-world.html");

  try {
    const result = await exportPresentation({
      format: "html",
      presentationPath: resolve(REPO_ROOT, "examples/hello-world.json"),
      outputPath,
    });

    assert.equal(result.outputPath, outputPath);
    assert.deepEqual(result.warnings, []);

    const html = await readFile(outputPath, "utf-8");
    const dom = new JSDOM(html);
    const { document } = dom.window;

    const sections = document.querySelectorAll("#apb-slides > section");
    assert.equal(sections.length, 3);

    const deckScript = document.getElementById("apb-deck-data");
    assert.ok(deckScript, "Expected embedded #apb-deck-data script");
    assert.equal(deckScript.getAttribute("type"), "application/json");
    const embeddedDeck = JSON.parse(deckScript.textContent);
    assert.equal(embeddedDeck.presentation.metadata.title, "Hello World");
    assert.equal(embeddedDeck.presentation.slides.length, 3);

    // Zero external scripts, module scripts, or external stylesheets
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i);
    assert.doesNotMatch(html, /<script\b[^>]*\btype=["']module["']/i);
    assert.doesNotMatch(html, /<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=/i);
    assert.doesNotMatch(html, /<link\b[^>]*\bhref=[^>]*\brel=["']stylesheet["']/i);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("exportPresentationToHtml inlines local images in examples/image-demo.json as base64 data URIs", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-images-"));
  const outputPath = join(tempDir, "image-demo.html");

  try {
    const result = await exportPresentationToHtml({
      presentationPath: resolve(REPO_ROOT, "examples/image-demo.json"),
      outputPath,
    });

    assert.deepEqual(result.warnings, []);

    const html = await readFile(outputPath, "utf-8");
    const dom = new JSDOM(html);
    const images = Array.from(dom.window.document.querySelectorAll("#apb-slides img"));

    assert.ok(images.length >= 4, "Expected at least 4 slide images");
    for (const img of images) {
      const src = img.getAttribute("src") || "";
      assert.match(
        src,
        /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/,
        `Expected inlined JPEG data URI, got: ${src.slice(0, 60)}`,
      );
    }
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("exportPresentationToHtml renders KaTeX math with WOFF2-only fonts and stays under 1.5 MB", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-math-"));
  const outputPath = join(tempDir, "markdown-math-demo.html");

  try {
    const result = await exportPresentationToHtml({
      presentationPath: resolve(REPO_ROOT, "examples/markdown-math-demo.json"),
      outputPath,
    });

    assert.deepEqual(result.warnings, []);

    const fileStats = await stat(outputPath);
    assert.ok(
      fileStats.size < 1.5 * 1024 * 1024,
      `Expected markdown-math-demo.html < 1.5 MB, got ${fileStats.size} bytes`,
    );

    const html = await readFile(outputPath, "utf-8");
    const dom = new JSDOM(html);
    const { document } = dom.window;

    // KaTeX markup rendered
    const katexNodes = document.querySelectorAll("#apb-slides .katex");
    assert.ok(
      katexNodes.length >= 4,
      `Expected >= 4 rendered .katex expressions, found ${katexNodes.length}`,
    );

    // Prism syntax highlighting rendered for fenced ```js code block
    const tokenNodes = document.querySelectorAll("#apb-slides code.language-js .token");
    assert.ok(tokenNodes.length > 0, "Expected Prism syntax highlighting tokens");

    // Inlined WOFF2 fonts ONLY — zero .woff, .ttf, or relative fonts/ URLs
    assert.match(html, /data:font\/woff2;base64,/);
    assert.doesNotMatch(html, /data:font\/woff;base64,/i);
    assert.doesNotMatch(html, /data:font\/ttf;base64,/i);
    assert.doesNotMatch(html, /data:application\/font-woff;base64,/i);
    assert.doesNotMatch(html, /data:font\/truetype;base64,/i);
    assert.doesNotMatch(html, /url\(["']?fonts\/KaTeX_/i);
    assert.doesNotMatch(html, /format\(["']woff["']\)/i);
    assert.doesNotMatch(html, /format\(["']truetype["']\)/i);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("buildStandaloneHtml safely escapes </script><script>alert(1)</script> in slide content and embedded JSON", async () => {
  const payload = "</script><script>alert(1)</script>";
  const presentationData = {
    presentation: {
      metadata: {
        title: `XSS Test ${payload}`,
        theme: "default",
      },
      slides: [
        {
          id: "xss-slide",
          title: `Slide ${payload}`,
          layout: "single-column",
          elements: [
            {
              type: "text",
              content: `Text with payload: ${payload}`,
              position: { area: "content" },
            },
            {
              type: "code",
              language: "javascript",
              code: `const x = "${payload}";`,
              position: { area: "content", order: 1 },
            },
          ],
        },
      ],
    },
  };

  const { html } = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
  });

  // Verify the raw </script><script> sequence cannot break out of #apb-deck-data
  const dom = new JSDOM(html);
  const { document } = dom.window;

  const scripts = Array.from(document.querySelectorAll("script"));
  assert.equal(
    scripts.length,
    2,
    "Expected strictly 2 <script> tags (#apb-deck-data and inline runtime)",
  );
  assert.equal(scripts[0].id, "apb-deck-data");
  assert.equal(scripts[0].getAttribute("type"), "application/json");

  const parsedDeck = JSON.parse(scripts[0].textContent);
  assert.equal(
    parsedDeck.presentation.slides[0].elements[0].content,
    `Text with payload: ${payload}`,
  );
  assert.equal(
    document.querySelectorAll("#apb-slides script").length,
    0,
    "No raw <script> elements should exist inside slides",
  );
  assert.doesNotMatch(
    scripts[0].innerHTML,
    /<\/script/i,
    "Raw </script must be escaped inside #apb-deck-data",
  );
});

test("buildStandaloneHtml renders all KaTeX delimiter forms and skips math inside code elements", async () => {
  const presentationData = {
    presentation: {
      metadata: {
        title: "Delimiter Test",
        theme: "default",
      },
      slides: [
        {
          id: "math-delimiters",
          layout: "single-column",
          speakerNotes: "Private note with $a+b$ should stay hidden",
          elements: [
            {
              type: "text",
              content:
                "Inline $x^2$, parens \\\\(y^2\\\\), display $$z^2$$, brackets \\\\[w^2\\\\], and code `$not_math$`.",
            },
          ],
        },
      ],
    },
  };

  const { html } = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
  });

  const dom = new JSDOM(html);
  const { document } = dom.window;

  const katexInContent = document.querySelectorAll(".slide-content .katex");
  assert.equal(katexInContent.length, 4);

  const inlineCode = document.querySelector(".slide-content code");
  assert.equal(inlineCode?.textContent, "$not_math$");
  assert.equal(inlineCode?.querySelector(".katex"), null);

  // Speaker notes must not be rendered visibly on the canvas
  assert.match(html, /\.reveal\s+aside\.notes[\s\S]*?display:\s*none\s*!important/);
});

test("buildStandaloneHtml handles local branding, backgrounds, remote URLs, and missing local asset warnings", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-assets-"));
  const localSvgPath = join(tempDir, "logo.svg");
  const localBgPath = join(tempDir, "bg.png");

  try {
    await writeFile(
      localSvgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    // 1x1 transparent PNG
    await writeFile(
      localBgPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );

    const presentationData = {
      presentation: {
        metadata: {
          title: "Asset Inlining Test",
          theme: "default",
          branding: {
            logo: {
              src: "./logo.svg",
              alt: "Brand",
            },
          },
        },
        slides: [
          {
            id: "slide-bg-image",
            layout: "single-column",
            background: "./bg.png",
            elements: [
              {
                type: "image",
                src: "https://example.com/remote.png",
                alt: "Remote image",
              },
              {
                type: "image",
                src: "./missing-image.png",
                alt: "Missing local image",
              },
            ],
          },
          {
            id: "slide-bg-hex",
            layout: "single-column",
            background: "#0f172a",
            elements: [
              {
                type: "text",
                content: "Hex background slide",
              },
            ],
          },
        ],
      },
    };

    const { html, warnings } = await buildStandaloneHtml({
      presentationData,
      baseDir: tempDir,
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /missing-image\.png/);

    const dom = new JSDOM(html);
    const { document } = dom.window;

    const brandImg = document.querySelector(".slide-brand img");
    assert.ok(brandImg);
    assert.match(
      brandImg.getAttribute("src"),
      /^data:image\/svg\+xml;base64,/,
    );

    const sections = document.querySelectorAll("#apb-slides > section");
    assert.match(
      sections[0].getAttribute("data-background"),
      /^data:image\/png;base64,/,
    );
    assert.equal(sections[1].getAttribute("data-background"), "#0f172a");

    const slideImages = sections[0].querySelectorAll(".image-element img");
    assert.equal(
      slideImages[0].getAttribute("src"),
      "https://example.com/remote.png",
    );
    assert.equal(slideImages[1].getAttribute("src"), "./missing-image.png");
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("buildStandaloneHtml embeds provided Mermaid SVGs and falls back gracefully when unavailable", async () => {
  const presentationData = {
    presentation: {
      metadata: {
        title: "Mermaid Test",
        theme: "default",
      },
      slides: [
        {
          id: "mermaid-slide",
          layout: "single-column",
          elements: [
            {
              type: "mermaid",
              diagram: "graph LR\n  A[Start] --> B[End]",
            },
          ],
        },
      ],
    },
  };

  const withSvg = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
    mermaidSvgs: [
      '<svg id="m1" width="200" height="100" xmlns="http://www.w3.org/2000/svg"><rect width="200" height="100"/></svg>',
    ],
  });

  const domWithSvg = new JSDOM(withSvg.html);
  const embeddedSvg = domWithSvg.window.document.querySelector(".mermaid-frame svg");
  assert.ok(embeddedSvg, "Expected embedded Mermaid SVG");
  assert.equal(embeddedSvg.getAttribute("viewBox"), "0 0 200 100");
  assert.equal(withSvg.warnings.length, 0);

  const withoutSvg = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
    mermaidSvgs: null,
  });

  const domFallback = new JSDOM(withoutSvg.html);
  const fallbackPre = domFallback.window.document.querySelector(
    ".mermaid-frame pre.mermaid-fallback",
  );
  assert.ok(fallbackPre, "Expected .mermaid-fallback pre block");
  assert.match(fallbackPre.textContent, /A\[Start\] --> B\[End\]/);
  assert.ok(withoutSvg.warnings.length >= 1);
});

test("buildStandaloneHtml throws structured validationResult error on invalid deck", async () => {
  await assert.rejects(
    () => buildStandaloneHtml({ presentationData: { invalid: true } }),
    (error) => {
      assert.ok(error.validationResult);
      assert.equal(error.validationResult.valid, false);
      assert.ok(Array.isArray(error.validationResult.errors));
      assert.ok(error.validationResult.errors.length > 0);
      return true;
    },
  );
});

test(
  "browser file:// integration: standalone hello-world.html loads offline with zero errors, navigates slides, and opens Overview Grid",
  { skip: !chromeExecutablePath && "No local Chrome executable found" },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-html-browser-"));
    const helloPath = join(tempDir, "hello-world.html");
    const mathPath = join(tempDir, "markdown-math-demo.html");
    let browser = null;

    try {
      await exportPresentationToHtml({
        presentationPath: resolve(REPO_ROOT, "examples/hello-world.json"),
        outputPath: helloPath,
      });
      await exportPresentationToHtml({
        presentationPath: resolve(REPO_ROOT, "examples/markdown-math-demo.json"),
        outputPath: mathPath,
      });

      browser = await puppeteer.launch({
        args: ["--disable-dev-shm-usage", "--hide-scrollbars"],
        executablePath: chromeExecutablePath,
        headless: true,
      });

      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 720 });

      const pageErrors = [];
      const consoleErrors = [];
      const failedRequests = [];
      const externalRequests = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });
      page.on("requestfailed", (req) => {
        failedRequests.push(`${req.url()} (${req.failure()?.errorText})`);
      });
      page.on("request", (req) => {
        const url = req.url();
        if (!url.startsWith("file://") && !url.startsWith("data:")) {
          externalRequests.push(url);
        }
      });

      await page.goto(pathToFileURL(helloPath).toString(), {
        waitUntil: "load",
      });

      // Verify initial slide 0
      const initialState = await page.evaluate(() => {
        const present = document.querySelector("#apb-slides > section.present");
        return {
          total: document.querySelectorAll("#apb-slides > section").length,
          presentText: present?.textContent?.trim() || "",
          index: window.__apbStandalone?.getCurrentIndex?.(),
        };
      });
      assert.equal(initialState.total, 3);
      assert.equal(initialState.index, 0);
      assert.match(initialState.presentText, /Hello World/);

      // Press ArrowRight -> advances to slide 1
      await page.keyboard.press("ArrowRight");
      const afterArrowRight = await page.evaluate(() => {
        const present = document.querySelector("#apb-slides > section.present");
        return {
          index: window.__apbStandalone?.getCurrentIndex?.(),
          hash: window.location.hash,
          presentText: present?.textContent?.trim() || "",
        };
      });
      assert.equal(afterArrowRight.index, 1);
      assert.equal(afterArrowRight.hash, "#/1");
      assert.match(afterArrowRight.presentText, /What is This\?/);

      // Press Escape -> opens Overview Grid with 3 visible thumbnails
      await page.keyboard.press("Escape");
      const overviewState = await page.evaluate(() => {
        const overlay = document.getElementById("slide-overview-overlay");
        const cards = Array.from(document.querySelectorAll(".overview-card"));
        const visibleCards = cards.filter((card) => {
          const rect = card.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        return {
          overlayVisible: overlay?.classList.contains("visible") || false,
          cardCount: cards.length,
          visibleCardCount: visibleCards.length,
          currentCardIndex: cards.findIndex((c) =>
            c.classList.contains("is-current"),
          ),
        };
      });
      assert.equal(overviewState.overlayVisible, true);
      assert.equal(overviewState.cardCount, 3);
      assert.equal(overviewState.visibleCardCount, 3);
      assert.equal(overviewState.currentCardIndex, 1);

      // Click 3rd card -> jumps to slide 2 and closes Overview Grid
      await page.click('.overview-card[data-slide-index="2"]');
      const afterOverviewSelect = await page.evaluate(() => {
        const overlay = document.getElementById("slide-overview-overlay");
        const present = document.querySelector("#apb-slides > section.present");
        return {
          overlayVisible: overlay?.classList.contains("visible") || false,
          index: window.__apbStandalone?.getCurrentIndex?.(),
          presentText: present?.textContent?.trim() || "",
        };
      });
      assert.equal(afterOverviewSelect.overlayVisible, false);
      assert.equal(afterOverviewSelect.index, 2);
      assert.match(afterOverviewSelect.presentText, /Thank You!/);

      // Also open markdown-math-demo.html over file:// and verify KaTeX renders with zero errors
      await page.goto(pathToFileURL(mathPath).toString(), {
        waitUntil: "load",
      });
      await page.keyboard.press("ArrowRight");
      const mathCheck = await page.evaluate(() => {
        const present = document.querySelector("#apb-slides > section.present");
        const katexCount = present?.querySelectorAll(".katex").length || 0;
        return { katexCount };
      });
      assert.ok(mathCheck.katexCount >= 2, "Expected KaTeX math on slide 2");

      // Also verify fragments, speaker notes hiding, and blackout over file://
      const fragDeckPath = join(tempDir, "frag-notes-deck.json");
      const fragHtmlPath = join(tempDir, "frag-notes-deck.html");
      await writeFile(
        fragDeckPath,
        JSON.stringify({
          presentation: {
            metadata: {
              title: "Fragments & Notes",
              theme: "default",
              controls: { slideNumbers: true, progress: true, showNotes: true },
            },
            slides: [
              {
                id: "s1",
                layout: "single-column",
                speakerNotes: "SECRET STANDALONE NOTE",
                elements: [
                  { type: "text", content: "# Slide One" },
                  {
                    type: "callout",
                    calloutType: "tip",
                    content: "Fragment 1",
                    animation: { fragment: true, type: "fade" },
                  },
                ],
              },
              {
                id: "s2",
                layout: "single-column",
                elements: [{ type: "text", content: "# Slide Two" }],
              },
            ],
          },
        }),
      );
      await exportPresentationToHtml({
        presentationPath: fragDeckPath,
        outputPath: fragHtmlPath,
      });

      await page.goto(pathToFileURL(fragHtmlPath).toString(), {
        waitUntil: "load",
      });
      const fragInitial = await page.evaluate(() => {
        const notes = document.querySelector("aside.notes");
        const frag = document.querySelector("#apb-slides > section.present .fragment");
        const slideNum = document.getElementById("apb-slide-number");
        return {
          notesDisplay: notes ? getComputedStyle(notes).display : null,
          fragVisible: frag ? frag.classList.contains("visible") : null,
          slideNumText: slideNum?.textContent?.trim(),
          slideNumHidden: slideNum?.hidden,
        };
      });
      assert.equal(fragInitial.notesDisplay, "none");
      assert.equal(fragInitial.fragVisible, false);
      assert.equal(fragInitial.slideNumHidden, false);
      assert.equal(fragInitial.slideNumText, "1 / 2");

      // First ArrowRight reveals fragment, stays on slide 0
      await page.keyboard.press("ArrowRight");
      const fragRevealed = await page.evaluate(() => ({
        index: window.__apbStandalone.getCurrentIndex(),
        fragVisible: document
          .querySelector("#apb-slides > section.present .fragment")
          ?.classList.contains("visible"),
      }));
      assert.equal(fragRevealed.index, 0);
      assert.equal(fragRevealed.fragVisible, true);

      // Second ArrowRight advances to slide 1
      await page.keyboard.press("ArrowRight");
      const advanced = await page.evaluate(() => ({
        index: window.__apbStandalone.getCurrentIndex(),
        slideNumText: document.getElementById("apb-slide-number")?.textContent?.trim(),
      }));
      assert.equal(advanced.index, 1);
      assert.equal(advanced.slideNumText, "2 / 2");

      // Press B to toggle blackout, Escape to dismiss blackout
      await page.keyboard.press("b");
      const blackoutOn = await page.evaluate(() =>
        document.getElementById("apb-blackout")?.classList.contains("visible"),
      );
      assert.equal(blackoutOn, true);
      await page.keyboard.press("Escape");
      const blackoutOff = await page.evaluate(() =>
        document.getElementById("apb-blackout")?.classList.contains("visible"),
      );
      assert.equal(blackoutOff, false);

      assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(
        consoleErrors,
        [],
        `Console errors: ${consoleErrors.join("; ")}`,
      );
      assert.deepEqual(
        failedRequests,
        [],
        `Failed requests: ${failedRequests.join("; ")}`,
      );
      assert.deepEqual(
        externalRequests,
        [],
        `External requests: ${externalRequests.join("; ")}`,
      );
    } finally {
      try {
        await browser?.close();
      } catch {
        // ignore
      }
      await rm(tempDir, { force: true, recursive: true });
    }
  },
);
