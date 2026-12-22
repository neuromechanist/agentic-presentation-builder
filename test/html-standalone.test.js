import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

test("exportPresentationToHtml exports examples/hello-world.json as a single offline HTML file with valid CSP", async () => {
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

    // Zero external scripts, module scripts, external links, or CSS @import
    assert.equal(document.querySelectorAll("script[src]").length, 0);
    assert.equal(document.querySelectorAll("link[href]").length, 0);
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i);
    assert.doesNotMatch(html, /<script\b[^>]*\btype=["']module["']/i);
    assert.doesNotMatch(html, /<link\b[^>]*\bhref=/i);
    const styleText = Array.from(document.querySelectorAll("style"))
      .map((el) => el.textContent || "")
      .join("\n");
    assert.doesNotMatch(styleText, /@import\b/i);

    // Verify CSP meta tag matches SHA-256 hash of inline runtime script
    const cspMeta = document.querySelector(
      'meta[http-equiv="Content-Security-Policy"]',
    );
    assert.ok(cspMeta, "Expected CSP meta tag");
    const cspContent = cspMeta.getAttribute("content") || "";
    const runtimeScriptEl = Array.from(document.querySelectorAll("script")).find(
      (el) => el.id !== "apb-deck-data",
    );
    assert.ok(runtimeScriptEl, "Expected inline runtime script");
    const expectedHash = createHash("sha256")
      .update(runtimeScriptEl.textContent, "utf-8")
      .digest("base64");
    assert.match(cspContent, /default-src 'none'/);
    assert.ok(
      cspContent.includes(`script-src 'sha256-${expectedHash}'`),
      "CSP script-src must include exact SHA-256 hash of runtime script",
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("exportPresentationToHtml inlines all 5 local images in examples/image-demo.json as base64 data URIs", async () => {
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
    const images = Array.from(
      dom.window.document.querySelectorAll("#apb-slides img"),
    );

    assert.equal(images.length, 5, "Expected exact 5 slide images in image-demo.json");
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
    const tokenNodes = document.querySelectorAll(
      "#apb-slides code.language-js .token",
    );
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

test("buildStandaloneHtml strips speakerNotes from slide DOM and #apb-deck-data and renders all KaTeX delimiters", async () => {
  const secretNote = "CONFIDENTIAL_SPEAKER_NOTE_987654";
  const presentationData = {
    presentation: {
      metadata: {
        title: "Delimiter and Privacy Test",
        theme: "default",
        controls: { showNotes: true },
      },
      slides: [
        {
          id: "math-delimiters",
          layout: "single-column",
          speakerNotes: `${secretNote} with $a+b$`,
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

  assert.ok(
    !html.includes(secretNote),
    "Exported standalone HTML must never include speakerNotes text",
  );

  const dom = new JSDOM(html);
  const { document } = dom.window;

  assert.equal(document.querySelectorAll("aside.notes").length, 0);
  const embedded = JSON.parse(
    document.getElementById("apb-deck-data").textContent,
  );
  assert.equal(embedded.presentation.slides[0].speakerNotes, undefined);

  const katexInContent = document.querySelectorAll(".slide-content .katex");
  assert.equal(katexInContent.length, 4);

  const inlineCode = document.querySelector(".slide-content code");
  assert.equal(inlineCode?.textContent, "$not_math$");
  assert.equal(inlineCode?.querySelector(".katex"), null);
});

test("buildStandaloneHtml restricts local asset inlining to image extensions and warns on outside-baseDir or missing files", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-assets-"));
  const deckDir = join(tempDir, "deck");
  const localSvgPath = join(deckDir, "logo.svg");
  const localBgPath = join(deckDir, "bg.png");
  const outsideImgPath = join(tempDir, "outside.png");
  const secretTextPath = join(tempDir, "secret.json");

  try {
    await mkdir(deckDir, { recursive: true });
    await writeFile(
      localSvgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(localBgPath, tinyPng);
    await writeFile(outsideImgPath, tinyPng);
    await writeFile(secretTextPath, '{"secret":"DO_NOT_INLINE"}');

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
              {
                type: "image",
                src: "../secret.json",
                alt: "Disallowed non-image path",
              },
              {
                type: "image",
                src: "../outside.png",
                alt: "Outside baseDir valid image",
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
      baseDir: deckDir,
    });

    assert.ok(
      warnings.some((w) => w.includes("missing-image.png")),
      "Expected warning for missing local image",
    );
    assert.ok(
      warnings.some(
        (w) => w.includes("secret.json") && /non-image/i.test(w),
      ),
      "Expected warning refusing non-image file",
    );
    assert.ok(
      warnings.some(
        (w) => w.includes("outside.png") && /outside presentation directory/i.test(w),
      ),
      "Expected warning when local asset resolves outside baseDir",
    );
    assert.ok(
      !html.includes(Buffer.from('{"secret":"DO_NOT_INLINE"}').toString("base64")),
      "Non-image file contents must never be base64-inlined",
    );

    const dom = new JSDOM(html);
    const { document } = dom.window;

    const brandImg = document.querySelector(".slide-brand img");
    assert.ok(brandImg);
    assert.match(brandImg.getAttribute("src"), /^data:image\/svg\+xml;base64,/);

    const sections = document.querySelectorAll("#apb-slides > section");
    assert.match(
      sections[0].getAttribute("data-background-image"),
      /^data:image\/png;base64,/,
    );
    assert.equal(sections[1].getAttribute("data-background"), "#0f172a");

    const slideImages = sections[0].querySelectorAll(".image-element img");
    assert.equal(
      slideImages[0].getAttribute("src"),
      "https://example.com/remote.png",
    );
    assert.equal(slideImages[1].getAttribute("src"), "./missing-image.png");
    assert.equal(slideImages[2].getAttribute("src"), "../secret.json");
    assert.match(
      slideImages[3].getAttribute("src"),
      /^data:image\/png;base64,/,
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("buildStandaloneHtml sanitizes and namespaces Mermaid SVGs and falls back gracefully when unavailable", async () => {
  const presentationData = {
    presentation: {
      metadata: {
        title: "Mermaid Security & Namespacing Test",
        theme: "default",
      },
      slides: [
        {
          id: "mermaid-slide-1",
          layout: "single-column",
          elements: [
            {
              type: "mermaid",
              diagram: "graph LR\n  A[Start] --> B[End]",
            },
          ],
        },
        {
          id: "mermaid-slide-2",
          layout: "single-column",
          elements: [
            {
              type: "mermaid",
              diagram: "sequenceDiagram\n  Alice->>Bob: Hi",
            },
          ],
        },
      ],
    },
  };

  const dirtySvg =
    '<svg id="m1" onload="alert(1)" width="200" height="100" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
    "<style>#m1 .edge { stroke: #abc; }</style>" +
    "<defs><marker id=\"arrowhead\"><path d=\"M0,0 L10,5 L0,10 Z\"/></marker></defs>" +
    "<script>alert(2)</script>" +
    '<a href="javascript:alert(3)" xlink:href="vbscript:msgbox(1)"><rect onclick="alert(4)" width="200" height="100" marker-end="url(#arrowhead)"/></a>' +
    "</svg>";

  const withSvg = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
    mermaidSvgs: [dirtySvg, dirtySvg],
  });

  const domWithSvg = new JSDOM(withSvg.html);
  const { document: docSvg } = domWithSvg.window;
  const svgs = Array.from(docSvg.querySelectorAll(".mermaid-frame svg"));
  assert.equal(svgs.length, 2);
  assert.equal(withSvg.warnings.length, 0);

  // Sanitization assertions
  assert.equal(docSvg.querySelectorAll(".mermaid-frame script").length, 0);
  for (const svg of svgs) {
    assert.equal(svg.getAttribute("onload"), null);
    assert.equal(svg.getAttribute("viewBox"), "0 0 200 100");
    assert.equal(svg.querySelector("rect")?.getAttribute("onclick"), null);
    assert.equal(svg.querySelector("a")?.getAttribute("href"), null);
    assert.equal(svg.querySelector("a")?.getAttribute("xlink:href"), null);
  }

  // Build-time SVG ID namespacing assertions (no duplicate IDs across slides)
  const allSvgIds = Array.from(docSvg.querySelectorAll(".mermaid-frame [id]")).map(
    (el) => el.getAttribute("id"),
  );
  assert.equal(
    new Set(allSvgIds).size,
    allSvgIds.length,
    `Expected unique namespaced SVG IDs, found duplicates: ${allSvgIds.join(", ")}`,
  );
  assert.ok(allSvgIds.includes("mmd-s0-d0-arrowhead"));
  assert.ok(allSvgIds.includes("mmd-s1-d0-arrowhead"));
  assert.equal(
    svgs[0].querySelector("rect")?.getAttribute("marker-end"),
    "url(#mmd-s0-d0-arrowhead)",
  );
  assert.equal(
    svgs[1].querySelector("rect")?.getAttribute("marker-end"),
    "url(#mmd-s1-d0-arrowhead)",
  );
  assert.match(svgs[0].querySelector("style")?.textContent || "", /#mmd-s0-d0-m1\b/);
  assert.match(svgs[0].querySelector("style")?.textContent || "", /stroke:\s*#abc/);

  // Fallback path without SVGs
  const withoutSvg = await buildStandaloneHtml({
    presentationData,
    baseDir: REPO_ROOT,
    mermaidSvgs: null,
  });

  const domFallback = new JSDOM(withoutSvg.html);
  const fallbackPres = domFallback.window.document.querySelectorAll(
    ".mermaid-frame pre.mermaid-fallback",
  );
  assert.equal(fallbackPres.length, 2);
  assert.match(fallbackPres[0].textContent, /A\[Start\] --> B\[End\]/);
  assert.ok(withoutSvg.warnings.length >= 1);
});

test("exportPresentationToHtml falls back to .mermaid-fallback with warning when chromePath does not exist", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "apb-html-mermaid-fallback-"));
  const deckPath = join(tempDir, "mermaid-deck.json");
  const outputPath = join(tempDir, "mermaid-deck.html");

  try {
    await writeFile(
      deckPath,
      JSON.stringify({
        presentation: {
          metadata: { title: "Mermaid Fallback", theme: "default" },
          slides: [
            {
              id: "s1",
              layout: "single-column",
              elements: [
                { type: "mermaid", diagram: "graph TD\n  X --> Y" },
              ],
            },
          ],
        },
      }),
    );

    const result = await exportPresentationToHtml({
      presentationPath: deckPath,
      outputPath,
      chromePath: "/nonexistent-chrome-binary-for-test",
    });

    assert.ok(
      result.warnings.length >= 1,
      "Expected warning when Chrome is unavailable",
    );
    assert.ok(
      result.warnings.some((w) => /Chrome unavailable|fallback/i.test(w)),
    );

    const html = await readFile(outputPath, "utf-8");
    const dom = new JSDOM(html);
    const fallback = dom.window.document.querySelector(
      ".mermaid-frame pre.mermaid-fallback",
    );
    assert.ok(fallback, "Expected .mermaid-fallback block");
    assert.match(fallback.textContent, /X --> Y/);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test(
  "exportPresentationToHtml captures multi-diagram Mermaid SVGs via headless Chrome with unique SVG IDs",
  { skip: !chromeExecutablePath && "No local Chrome executable found" },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-html-mermaid-chrome-"));
    const deckPath = join(tempDir, "two-mermaid.json");
    const outputPath = join(tempDir, "two-mermaid.html");

    try {
      await writeFile(
        deckPath,
        JSON.stringify({
          presentation: {
            metadata: { title: "Two Mermaid Diagrams", theme: "default" },
            slides: [
              {
                id: "seq-1",
                layout: "single-column",
                elements: [
                  {
                    type: "mermaid",
                    diagram: "sequenceDiagram\n  Alice->>Bob: Request 1",
                  },
                ],
              },
              {
                id: "seq-2",
                layout: "single-column",
                elements: [
                  {
                    type: "mermaid",
                    diagram: "sequenceDiagram\n  Bob-->>Alice: Response 2",
                  },
                ],
              },
            ],
          },
        }),
      );

      const result = await exportPresentationToHtml({
        presentationPath: deckPath,
        outputPath,
        chromePath: chromeExecutablePath,
      });

      assert.deepEqual(result.warnings, []);
      const html = await readFile(outputPath, "utf-8");
      const dom = new JSDOM(html);
      const { document } = dom.window;

      const svgs = document.querySelectorAll(".mermaid-frame svg");
      assert.equal(svgs.length, 2, "Expected 2 rendered Mermaid SVG diagrams");
      assert.equal(
        document.querySelectorAll(".mermaid-fallback").length,
        0,
        "Expected zero Mermaid fallbacks",
      );

      const svgIds = Array.from(
        document.querySelectorAll(".mermaid-frame svg, .mermaid-frame svg [id]"),
      )
        .map((el) => el.getAttribute("id"))
        .filter(Boolean);
      assert.ok(svgIds.length > 0, "Expected SVG IDs inside Mermaid diagrams");
      assert.equal(
        new Set(svgIds).size,
        svgIds.length,
        "Expected zero duplicate SVG IDs across rendered Mermaid diagrams",
      );
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  },
);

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
  "browser file:// integration: standalone HTML loads offline under CSP with zero errors, navigates slides/fragments, and renders scaled Overview Grid",
  { skip: !chromeExecutablePath && "No local Chrome executable found" },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "apb-html-browser-"));
    const helloPath = join(tempDir, "hello-world.html");
    const mathPath = join(tempDir, "markdown-math-demo.html");
    const fragDeckPath = join(tempDir, "frag-notes-deck.json");
    const fragHtmlPath = join(tempDir, "frag-notes-deck.html");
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
      const unexpectedRequests = [];
      let allowedDocUrl = pathToFileURL(helloPath).toString();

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
        const baseUrl = url.split("#")[0];
        if (baseUrl !== allowedDocUrl && !url.startsWith("data:")) {
          unexpectedRequests.push(url);
        }
      });

      await page.goto(allowedDocUrl, { waitUntil: "load" });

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

      // Press Escape -> opens Overview Grid with 3 properly scaled thumbnails containing slide text
      await page.keyboard.press("Escape");
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      const overviewState = await page.evaluate(() => {
        const overlay = document.getElementById("slide-overview-overlay");
        const cards = Array.from(document.querySelectorAll(".overview-card"));
        const thumbs = cards.map((card) => {
          const vp = card.querySelector(".overview-thumb-viewport");
          const stage = card.querySelector(".overview-thumb-stage");
          const vpRect = vp.getBoundingClientRect();
          const stageRect = stage.getBoundingClientRect();
          const clonedSection = stage.querySelector("section");
          return {
            vpWidth: vpRect.width,
            vpHeight: vpRect.height,
            stageWidth: stageRect.width,
            stageHeight: stageRect.height,
            clonedText: clonedSection?.textContent?.trim() || "",
          };
        });
        return {
          overlayVisible: overlay?.classList.contains("visible") || false,
          cardCount: cards.length,
          currentCardIndex: cards.findIndex((c) =>
            c.classList.contains("is-current"),
          ),
          thumbs,
        };
      });
      assert.equal(overviewState.overlayVisible, true);
      assert.equal(overviewState.cardCount, 3);
      assert.equal(overviewState.currentCardIndex, 1);
      for (const thumb of overviewState.thumbs) {
        assert.ok(thumb.vpWidth > 0 && thumb.vpHeight > 0);
        assert.ok(
          Math.abs(thumb.stageWidth - thumb.vpWidth) <= 2,
          `Stage width ${thumb.stageWidth} should match viewport width ${thumb.vpWidth} within 2px`,
        );
        assert.ok(
          Math.abs(thumb.stageHeight - thumb.vpHeight) <= 2,
          `Stage height ${thumb.stageHeight} should match viewport height ${thumb.vpHeight} within 2px`,
        );
      }
      assert.match(overviewState.thumbs[0].clonedText, /Hello World/);
      assert.match(overviewState.thumbs[1].clonedText, /What is This\?/);
      assert.match(overviewState.thumbs[2].clonedText, /Thank You!/);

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

      // Open markdown-math-demo.html over file:// and verify KaTeX renders with zero errors
      allowedDocUrl = pathToFileURL(mathPath).toString();
      await page.goto(allowedDocUrl, { waitUntil: "load" });
      await page.keyboard.press("ArrowRight");
      const mathCheck = await page.evaluate(() => {
        const present = document.querySelector("#apb-slides > section.present");
        const katexCount = present?.querySelectorAll(".katex").length || 0;
        return { katexCount };
      });
      assert.ok(mathCheck.katexCount >= 2, "Expected KaTeX math on slide 2");

      // Open fragments & stripped speakerNotes deck over file://
      allowedDocUrl = pathToFileURL(fragHtmlPath).toString();
      await page.goto(allowedDocUrl, { waitUntil: "load" });
      const fragInitial = await page.evaluate(() => {
        const notesCount = document.querySelectorAll("aside.notes").length;
        const frag = document.querySelector("#apb-slides > section.present .fragment");
        const slideNum = document.getElementById("apb-slide-number");
        return {
          notesCount,
          hasSecretText: document.documentElement.innerHTML.includes(
            "SECRET STANDALONE NOTE",
          ),
          fragVisible: frag ? frag.classList.contains("visible") : null,
          slideNumText: slideNum?.textContent?.trim(),
          slideNumHidden: slideNum?.hidden,
        };
      });
      assert.equal(fragInitial.notesCount, 0);
      assert.equal(fragInitial.hasSecretText, false);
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
        unexpectedRequests,
        [],
        `Unexpected network/file requests: ${unexpectedRequests.join("; ")}`,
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
