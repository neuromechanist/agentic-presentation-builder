import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { exportNativePptx } from "../src/export/pptx-native.js";
import { createPptxBrowserRenderers } from "../src/export/pptx-browser-helpers.js";
import {
  containsMath,
  latexToUnicode,
  splitTextAndDisplayMath,
} from "../src/export/pptx-math.js";
import { resolveChromeExecutablePath } from "../src/utils/chrome.js";

function hasLocalChrome() {
  try {
    resolveChromeExecutablePath();
    return true;
  } catch {
    return false;
  }
}

async function readPptxZip(pptxPath) {
  const bytes = await readFile(pptxPath);
  return JSZip.loadAsync(bytes);
}

async function getSlideXml(zip, slideNumber) {
  const entry = zip.file(`ppt/slides/slide${slideNumber}.xml`);
  assert.ok(entry, `slide${slideNumber}.xml should exist in PPTX archive`);
  return entry.async("string");
}

function extractTextContent(xml) {
  return Array.from(xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g))
    .map((m) => m[1])
    .join("");
}

test("pptx-math pure-Node unit tests", async (t) => {
  await t.test("containsMath detects inline and display math while ignoring code and currency", () => {
    assert.equal(containsMath("Einstein showed $E=mc^2$ holds."), true);
    assert.equal(containsMath("Inline paren \\(a + b\\) works."), true);
    assert.equal(containsMath("Display:\n$$\\int_0^1 x^2 dx$$"), true);
    assert.equal(containsMath("Brackets: \\[x^2 + y^2 = r^2\\]"), true);
    assert.equal(containsMath("It costs $5 and $10 at the store."), false);
    assert.equal(
      containsMath("Code: `const x = $a + $b;` and ```js\n`${x}`\n```"),
      false,
    );
    assert.equal(containsMath("Plain text without math."), false);
  });

  await t.test("splitTextAndDisplayMath preserves prose, blockquoted math, and ignores fenced code", () => {
    const mixed =
      "Intro prose.\n\n$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$\n\nClosing note.";
    const segs = splitTextAndDisplayMath(mixed);
    assert.deepEqual(segs, [
      { kind: "text", content: "Intro prose." },
      { kind: "display-math", content: "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}" },
      { kind: "text", content: "Closing note." },
    ]);

    const alertWithMath =
      "> [!IMPORTANT]\n> Display math works directly in markdown.\n>\n> $$\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\varepsilon_0}$$";
    const alertSegs = splitTextAndDisplayMath(alertWithMath);
    assert.equal(alertSegs.length, 2);
    assert.equal(alertSegs[0].kind, "text");
    assert.ok(alertSegs[0].content.includes("[!IMPORTANT]"));
    assert.ok(!alertSegs[0].content.trimEnd().endsWith(">"));
    assert.deepEqual(alertSegs[1], {
      kind: "display-math",
      content: "\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\varepsilon_0}",
    });

    const codeThenMath =
      "```js\nconsole.log(`Scaled to ${Math.round(ratio * 100)}%`);\n```\n\n$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$";
    const codeSegs = splitTextAndDisplayMath(codeThenMath);
    assert.equal(codeSegs.length, 2);
    assert.equal(codeSegs[0].kind, "text");
    assert.ok(codeSegs[0].content.includes("${Math.round"));
    assert.equal(codeSegs[1].kind, "display-math");
    assert.equal(codeSegs[1].content, "\\int_0^1 x^2\\,dx = \\frac{1}{3}");
  });

  await t.test("latexToUnicode converts Greek, fractions, accents, scripts, and operators cleanly", () => {
    assert.equal(latexToUnicode("E=mc^2"), "E=mc²");
    assert.equal(
      latexToUnicode("\\int_0^1 x^2\\,dx = \\frac{1}{3}"),
      "∫₀¹ x² dx = 1/3",
    );
    assert.equal(
      latexToUnicode("\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\varepsilon_0}"),
      "∇ · E\u20D7 = ρ/ε₀",
    );
    assert.equal(
      latexToUnicode("\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}"),
      "∑ᵢ₌₁ⁿ i = n(n+1)/2",
    );
    assert.equal(
      latexToUnicode("\\alpha + \\beta \\leq \\gamma \\neq \\infty"),
      "α + β ≤ γ ≠ ∞",
    );
    assert.equal(
      latexToUnicode("\\frac{a + b}{c + d}"),
      "(a + b)/(c + d)",
    );
    assert.equal(latexToUnicode("\\sqrt{x^2 + 1}"), "√(x² + 1)");
    assert.equal(latexToUnicode("x \\in \\mathbb{R}^n"), "x ∈ ℝⁿ");
    // Command-argument scripts, math wrappers, binomials, and matrix environments
    assert.equal(latexToUnicode("x^\\frac{1}{2}"), "x^(1/2)");
    assert.equal(latexToUnicode("x_\\text{max}"), "xₘₐₓ");
    assert.equal(latexToUnicode("A^\\mathrm{T}"), "Aᵀ");
    assert.equal(latexToUnicode("\\boldsymbol{\\beta}"), "β");
    assert.equal(latexToUnicode("\\binom{n}{k}"), "C(n, k)");
    assert.equal(
      latexToUnicode("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}"),
      "(a b\nc d)",
    );
    assert.equal(latexToUnicode("\\operatorname*{argmax}_x f"), "argmaxₓ f");
  });
});

test("native pptx exporter", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "pptx-test-"));
  t.after(async () => {
    await rm(tempDir, { force: true, recursive: true });
  });

  await t.test("exports hello-world to a valid pptx file with diagnostics shape", async () => {
    const output = join(tempDir, "hello-world.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/hello-world.json",
      outputPath: output,
    });
    assert.ok(existsSync(output), "output file should exist");
    assert.equal(result.outputPath, output);
    assert.ok(result.slideCount >= 1);
    assert.ok(Array.isArray(result.warnings));
    const stat = statSync(output);
    assert.ok(
      stat.size > 1000,
      `file should be non-trivial (got ${stat.size} bytes)`,
    );
  });

  await t.test("exports advanced-features-demo covering all element types", async () => {
    const output = join(tempDir, "advanced.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/advanced-features-demo.json",
      outputPath: output,
    });
    assert.ok(existsSync(output));
    assert.ok(result.slideCount >= 1);
  });

  await t.test("exports image-demo with real image assets", async () => {
    const output = join(tempDir, "images.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/image-demo.json",
      outputPath: output,
    });
    assert.ok(existsSync(output));
    assert.equal(result.warnings.length, 0);
  });

  await t.test("theme-showcase-dark emits dark bg 0F172A, light text F1F5F9, and centered title", async () => {
    const output = join(tempDir, "dark-theme.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/theme-showcase-dark.json",
      outputPath: output,
    });
    assert.equal(result.slideCount, 3);
    assert.equal(result.warnings.length, 0);

    const zip = await readPptxZip(output);
    const slide1Xml = await getSlideXml(zip, 1);
    const slide2Xml = await getSlideXml(zip, 2);

    assert.ok(
      slide1Xml.includes('<a:srgbClr val="0F172A"/>'),
      "slide 1 should have dark background 0F172A",
    );
    assert.ok(
      slide1Xml.includes('<a:srgbClr val="F1F5F9"/>'),
      "slide 1 should have light text F1F5F9",
    );
    assert.ok(
      !slide1Xml.includes('<a:srgbClr val="1E293B"/>'),
      "slide 1 should not use hardcoded light-theme default text 1E293B",
    );
    assert.ok(
      slide1Xml.includes('anchor="ctr"'),
      "title layout center elements should be vertically centered",
    );
    assert.ok(
      slide2Xml.includes('<a:srgbClr val="0F172A"/>') &&
        slide2Xml.includes('<a:srgbClr val="F1F5F9"/>'),
      "content slide should also carry dark theme background and light text",
    );
  });

  await t.test("dark theme table uses contrast-safe header text 0F172A on 60A5FA primary and honors customTheme fonts", async () => {
    const deckPath = join(tempDir, "dark-table-custom.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Dark Table & Custom Fonts",
          theme: "dark",
          aspectRatio: "16:9",
          customTheme: {
            fonts: {
              heading: "Inter, sans-serif",
              body: '"Source Sans 3", sans-serif',
            },
          },
        },
        slides: [
          {
            id: "data",
            layout: "single-column",
            elements: [
              {
                type: "text",
                content: "## Metrics Table",
                style: { fontSize: "xl" },
                position: { area: "header" },
              },
              {
                type: "table",
                headers: ["Metric", "Value", "Formula"],
                rows: [
                  ["Energy", "100 J", "$E=mc^2$"],
                  ["Rate", "0.95", "$\\alpha$"],
                ],
                position: { area: "content" },
              },
              {
                type: "code",
                code: "const ok = true;",
                language: "javascript",
                position: { area: "content", order: 1 },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    const output = join(tempDir, "dark-table-custom.pptx");
    await exportNativePptx({ presentationPath: deckPath, outputPath: output });

    const zip = await readPptxZip(output);
    const xml = await getSlideXml(zip, 1);

    assert.ok(xml.includes('<a:srgbClr val="0F172A"/>'), "dark slide background");
    assert.ok(xml.includes('typeface="Inter"'), "custom heading font should be applied");
    assert.ok(
      xml.includes('typeface="Source Sans 3"'),
      "custom body font should be applied",
    );

    // Inspect table XML specifically
    const tableMatch = xml.match(/<a:tbl>[\s\S]*?<\/a:tbl>/);
    assert.ok(tableMatch, "table XML should exist");
    const tableXml = tableMatch[0];
    const firstRowMatch = tableXml.match(/<a:tr\b[\s\S]*?<\/a:tr>/);
    assert.ok(firstRowMatch, "table header row should exist");
    const headerRowXml = firstRowMatch[0];

    assert.ok(
      headerRowXml.includes('<a:srgbClr val="60A5FA"/>'),
      "table header fill should use dark theme primary 60A5FA",
    );
    assert.ok(
      headerRowXml.includes('<a:srgbClr val="0F172A"/>'),
      "table header text should use contrast-safe dark text 0F172A on light-blue 60A5FA",
    );
    assert.ok(
      !headerRowXml.includes('<a:srgbClr val="FFFFFF"/>'),
      "table header text should not use low-contrast white on 60A5FA",
    );
    assert.ok(tableXml.includes("E=mc²"), "inline math inside table cells converts to Unicode");
    assert.ok(xml.includes('<a:srgbClr val="1E293B"/>'), "dark theme code/table surface fill present");
  });

  await t.test("callout-demo renders distinct accent colors for tip, warning, important, note, and info", async () => {
    const output = join(tempDir, "callouts.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/callout-demo.json",
      outputPath: output,
    });
    assert.equal(result.slideCount, 6);

    const zip = await readPptxZip(output);
    const slide2Xml = await getSlideXml(zip, 2); // tip, warning, important
    const slide3Xml = await getSlideXml(zip, 3); // note, info

    const extractCalloutShapes = (xml) =>
      Array.from(xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g))
        .map((m) => m[0])
        .filter((sp) => sp.includes('prst="roundRect"'));

    const slide2Callouts = extractCalloutShapes(slide2Xml);
    const slide3Callouts = extractCalloutShapes(slide3Xml);
    assert.equal(slide2Callouts.length, 3, "slide 2 should have 3 callout shapes");
    assert.equal(slide3Callouts.length, 2, "slide 3 should have 2 callout shapes");

    const assertCalloutPalette = (shapeXml, label, expectedBg, expectedBorder) => {
      const spPr = shapeXml.match(/<p:spPr>[\s\S]*?<\/p:spPr>/)?.[0] || "";
      const fillMatch = spPr.match(/<a:solidFill><a:srgbClr val="([0-9A-F]{6})"/);
      const lineMatch = spPr.match(/<a:ln\b[\s\S]*?<a:srgbClr val="([0-9A-F]{6})"/);
      assert.equal(
        fillMatch?.[1],
        expectedBg,
        `${label} callout fill should be ${expectedBg}`,
      );
      assert.equal(
        lineMatch?.[1],
        expectedBorder,
        `${label} callout border should be ${expectedBorder}`,
      );
    };

    const expected = [
      { shape: slide2Callouts[0], label: "tip", bg: "ECFDF5", border: "059669" },
      { shape: slide2Callouts[1], label: "warning", bg: "FFFBEB", border: "F59E0B" },
      { shape: slide2Callouts[2], label: "important", bg: "FEF2F2", border: "DC2626" },
      { shape: slide3Callouts[0], label: "note", bg: "EFF6FF", border: "3B82F6" },
      { shape: slide3Callouts[1], label: "info", bg: "EEF2FF", border: "6366F1" },
    ];

    for (const item of expected) {
      assertCalloutPalette(item.shape, item.label, item.bg, item.border);
    }

    const uniqueBorders = new Set(expected.map((e) => e.border));
    assert.equal(uniqueBorders.size, 5, "all 5 schema callout types must have distinct borders");
  });

  await t.test("markdown-math-demo converts inline math, styles GitHub alerts, and splits display math across sub-rects", async () => {
    const output = join(tempDir, "markdown-math.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/markdown-math-demo.json",
      outputPath: output,
    });
    assert.equal(result.slideCount, 3);

    const zip = await readPptxZip(output);
    const slide2Xml = await getSlideXml(zip, 2);
    const slide3Xml = await getSlideXml(zip, 3);

    const slide2Text = extractTextContent(slide2Xml);
    const slide3Text = extractTextContent(slide3Xml);

    // Inline math converted cleanly with zero raw $E=mc^2$
    assert.ok(slide2Text.includes("E=mc²"), "inline $E=mc^2$ should convert to E=mc²");
    assert.ok(!slide2Text.includes("$E=mc^2$"), "raw inline $ delimiters must not appear");

    // GitHub alerts styled with bold titles & distinct alert accent colors
    assert.ok(slide2Text.includes("TIP"), "GitHub [!TIP] alert title should be rendered");
    assert.ok(slide2Xml.includes('<a:srgbClr val="047857"/>'), "TIP alert accent color should be emitted");
    assert.ok(slide3Text.includes("IMPORTANT"), "GitHub [!IMPORTANT] alert title should be rendered");
    assert.ok(slide3Xml.includes('<a:srgbClr val="7C3AED"/>'), "IMPORTANT alert accent color should be emitted");
    assert.ok(slide3Text.includes("WARNING"), "GitHub [!WARNING] alert title should be rendered");
    assert.ok(slide3Xml.includes('<a:srgbClr val="B45309"/>'), "WARNING alert accent color should be emitted");

    // Surrounding prose on slides 2 & 3 preserved alongside display math
    assert.ok(slide2Text.includes("const ratio = width / slideWidth;"), "fenced code before display math preserved");
    assert.ok(slide3Text.includes("Display math works directly in markdown."), "alert prose before display math preserved");
    assert.ok(slide3Text.includes("without leaving markdown."), "prose after display math preserved");

    // Zero raw $$ or \frac leaked anywhere in slide XML
    assert.ok(!slide2Text.includes("$$") && !slide2Text.includes("\\frac"));
    assert.ok(!slide3Text.includes("$$") && !slide3Text.includes("\\frac"));

    if (hasLocalChrome()) {
      // With headless Chrome available, KaTeX display math embeds PNG images in ppt/media/
      const mediaFiles = Object.keys(zip.files).filter((f) =>
        f.startsWith("ppt/media/") && f.endsWith(".png"),
      );
      assert.ok(
        mediaFiles.length >= 3,
        `expected >=3 rasterized KaTeX display math PNG images, got ${mediaFiles.length}`,
      );
      assert.ok(slide2Xml.includes("<p:pic>"), "slide 2 should embed display math PNG");
      assert.ok(slide3Xml.includes("<p:pic>"), "slide 3 should embed display math PNG images");

      // Verify vertical sub-rect placement on slide 2: fenced code box sits above math PNG without overlap
      const codeShape = Array.from(slide2Xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)).find(
        (m) => m[0].includes("const ratio = width / slideWidth;"),
      );
      const mathPic = slide2Xml.match(/<p:pic>[\s\S]*?<\/p:pic>/);
      assert.ok(codeShape && mathPic, "both code text shape and math image should exist on slide 2");
      const codeY = Number(codeShape[0].match(/<a:off x="\d+" y="(\d+)"\/>/)[1]);
      const codeH = Number(codeShape[0].match(/<a:ext cx="\d+" cy="(\d+)"\/>/)[1]);
      const picY = Number(mathPic[0].match(/<a:off x="\d+" y="(\d+)"\/>/)[1]);
      assert.ok(
        picY >= codeY + codeH - 1000,
        `display math PNG y (${picY}) should sit below preceding prose/code bottom (${codeY + codeH})`,
      );
      assert.equal(result.warnings.length, 0, "no warnings expected when Chrome renders KaTeX");
    } else {
      assert.ok(slide2Text.includes("∫₀¹"), "Unicode fallback equation should appear");
      assert.ok(
        result.warnings.some((w) => w.code === "MATH_RENDER_FALLBACK"),
        "should record MATH_RENDER_FALLBACK when Chrome is unavailable",
      );
    }
  });

  await t.test("markdown-math-demo falls back cleanly to Unicode math with diagnostics when Chrome is unavailable", async () => {
    const output = join(tempDir, "markdown-math-fallback.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/markdown-math-demo.json",
      outputPath: output,
      chromePath: "/nonexistent/chrome-binary-for-test",
    });

    const zip = await readPptxZip(output);
    const slide2Text = extractTextContent(await getSlideXml(zip, 2));
    const slide3Text = extractTextContent(await getSlideXml(zip, 3));

    assert.ok(slide2Text.includes("E=mc²"));
    assert.ok(slide2Text.includes("∫₀¹"), "slide 2 display math falls back to Unicode");
    assert.ok(slide3Text.includes("∇ · E\u20D7 = ρ/ε₀"), "slide 3 Maxwell equation falls back to Unicode");
    assert.ok(slide3Text.includes("∑ᵢ₌₁ⁿ"), "slide 3 summation falls back to Unicode");
    assert.ok(!slide2Text.includes("$$") && !slide2Text.includes("\\frac"));
    assert.ok(!slide3Text.includes("$$") && !slide3Text.includes("\\frac"));

    const mathWarnings = result.warnings.filter(
      (w) => w.code === "MATH_RENDER_FALLBACK",
    );
    assert.equal(mathWarnings.length, 3, "should report 3 MATH_RENDER_FALLBACK warnings");
  });

  await t.test("branding SVG logo insets footer away from logo and embeds rasterized PNG (or warns when Chrome unavailable)", async () => {
    const svgLogoPath = join(tempDir, "brand-logo.svg");
    await writeFile(
      svgLogoPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40" width="120" height="40"><rect width="120" height="40" rx="6" fill="#2563EB"/><text x="16" y="26" fill="#FFFFFF" font-family="sans-serif" font-size="18">LAB</text></svg>',
      "utf-8",
    );

    const deckPath = join(tempDir, "branded-deck.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Branded Deck",
          theme: "default",
          aspectRatio: "16:9",
          branding: {
            logo: {
              src: "./brand-logo.svg",
              position: "bottom-left",
              size: "8%",
              margin: "2%",
            },
          },
        },
        slides: [
          {
            id: "slide-with-footer",
            layout: "single-column",
            elements: [
              {
                type: "text",
                content: "## Slide Heading",
                style: { fontSize: "xl" },
                position: { area: "header" },
              },
              {
                type: "text",
                content: "Main body content",
                position: { area: "content" },
              },
              {
                type: "text",
                content: "Confidential Footer Text",
                style: { fontSize: "small" },
                position: { area: "footer" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    const output = join(tempDir, "branded.pptx");
    const result = await exportNativePptx({
      presentationPath: deckPath,
      outputPath: output,
    });

    const zip = await readPptxZip(output);
    const xml = await getSlideXml(zip, 1);

    // Find footer shape x-offset in EMUs (1 inch = 914400 EMU)
    const shapeMatches = Array.from(xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g));
    const footerShape = shapeMatches.find((m) =>
      m[0].includes("Confidential Footer Text"),
    );
    assert.ok(footerShape, "footer shape should exist in slide XML");
    const footerOffMatch = footerShape[0].match(/<a:off x="(\d+)" y="(\d+)"\/>/);
    assert.ok(footerOffMatch, "footer shape should have position offset");
    const footerXIn = Number(footerOffMatch[1]) / 914400;

    // Logo occupies x = 2% (0.2667in), w = 8% (1.0666in) -> right edge = 1.3333in.
    // Inset should push footer to at least 1.3333 + 0.15 = 1.4833in (well past default pad 0.5in).
    assert.ok(
      footerXIn >= 1.45,
      `footer X (${footerXIn.toFixed(3)}in) should be inset past bottom-left logo right edge (1.333in)`,
    );

    if (hasLocalChrome()) {
      const pngMedia = Object.keys(zip.files).filter(
        (f) => f.startsWith("ppt/media/") && f.endsWith(".png"),
      );
      assert.ok(pngMedia.length >= 1, "SVG branding logo should be rasterized and embedded as PNG");
      const picMatch = xml.match(/<p:pic>[\s\S]*?<\/p:pic>/);
      assert.ok(picMatch, "slide should contain embedded branding image");

      const logoOff = picMatch[0].match(/<a:off x="(\d+)" y="(\d+)"\/>/);
      const logoExt = picMatch[0].match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/);
      assert.ok(logoOff && logoExt, "branding image should have position and extents");
      const logoXIn = Number(logoOff[1]) / 914400;
      const logoWIn = Number(logoExt[1]) / 914400;
      const logoHIn = Number(logoExt[2]) / 914400;
      const aspectRatio = logoWIn / logoHIn;
      assert.ok(
        Math.abs(aspectRatio - 3.0) <= 0.2,
        `120x40 branding logo aspect ratio should stay near 3.0 (got ${aspectRatio.toFixed(2)})`,
      );
      assert.ok(
        logoXIn + logoWIn <= footerXIn,
        `branding logo right edge (${(logoXIn + logoWIn).toFixed(3)}in) must not overlap footer x (${footerXIn.toFixed(3)}in)`,
      );
      assert.equal(result.warnings.length, 0);
    } else {
      assert.ok(
        result.warnings.some((w) => w.code === "SVG_RASTERIZE_FALLBACK"),
        "should record SVG_RASTERIZE_FALLBACK when Chrome is unavailable",
      );
    }

    // Also verify SVG branding fallback warning explicitly with unavailable Chrome
    const fallbackOut = join(tempDir, "branded-fallback.pptx");
    const fallbackRes = await exportNativePptx({
      presentationPath: deckPath,
      outputPath: fallbackOut,
      chromePath: "/nonexistent/chrome-binary-for-test",
    });
    assert.ok(
      fallbackRes.warnings.some((w) => w.code === "SVG_RASTERIZE_FALLBACK"),
      "should emit SVG_RASTERIZE_FALLBACK when Chrome is unavailable",
    );

    // Verify top-right branding insets header on the right and respects exclude
    const topRightDeckPath = join(tempDir, "branded-top-right.json");
    const topRightDeck = {
      presentation: {
        metadata: {
          title: "Top Right Branding",
          theme: "default",
          aspectRatio: "16:9",
          branding: {
            logo: {
              src: "./brand-logo.svg",
              position: "top-right",
              size: "8%",
              margin: "2%",
              exclude: ["excluded-slide"],
            },
          },
        },
        slides: [
          {
            id: "included-slide",
            layout: "single-column",
            elements: [
              {
                type: "text",
                content: "## Inset Header",
                style: { fontSize: "xl" },
                position: { area: "header" },
              },
              {
                type: "text",
                content: "Inline subscripts like $a_1 + b_2$ stay intact.",
                position: { area: "content" },
              },
              {
                type: "image",
                src: "./brand-logo.svg",
                position: { area: "content", order: 1 },
              },
            ],
          },
          {
            id: "excluded-slide",
            layout: "single-column",
            elements: [
              {
                type: "text",
                content: "## Full Width Header",
                style: { fontSize: "xl" },
                position: { area: "header" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(topRightDeckPath, JSON.stringify(topRightDeck, null, 2), "utf-8");
    const topRightOut = join(tempDir, "branded-top-right.pptx");
    await exportNativePptx({ presentationPath: topRightDeckPath, outputPath: topRightOut });

    const topRightZip = await readPptxZip(topRightOut);
    const incXml = await getSlideXml(topRightZip, 1);
    const excXml = await getSlideXml(topRightZip, 2);

    const incHeader = Array.from(incXml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)).find((m) =>
      m[0].includes("Inset Header"),
    );
    const excHeader = Array.from(excXml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)).find((m) =>
      m[0].includes("Full Width Header"),
    );
    assert.ok(incHeader && excHeader);
    const incW = Number(incHeader[0].match(/<a:ext cx="(\d+)" cy="\d+"\/>/)[1]) / 914400;
    const excW = Number(excHeader[0].match(/<a:ext cx="(\d+)" cy="\d+"\/>/)[1]) / 914400;
    assert.ok(
      incW < excW - 0.8,
      `top-right branded header width (${incW.toFixed(2)}in) should be narrower than excluded slide header (${excW.toFixed(2)}in)`,
    );
    assert.ok(
      extractTextContent(incXml).includes("a₁ + b₂"),
      "inline math with multiple underscores should convert cleanly without markdown italic corruption",
    );
    assert.ok(!excXml.includes("<p:pic>"), "excluded slide should not embed branding logo");
  });

  await t.test("bulletStyle none emits no PowerPoint bullet XML while disc and number emit bullets", async () => {
    const deckPath = join(tempDir, "bullet-styles.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Bullet Styles Test",
          theme: "default",
          aspectRatio: "16:9",
        },
        slides: [
          {
            id: "none-list",
            layout: "single-column",
            elements: [
              {
                type: "bullets",
                bulletStyle: "none",
                items: ["Plain line one", "Plain line two"],
                position: { area: "content" },
              },
            ],
          },
          {
            id: "disc-and-num",
            layout: "two-column",
            elements: [
              {
                type: "bullets",
                bulletStyle: "disc",
                items: ["Disc item"],
                position: { area: "left" },
              },
              {
                type: "bullets",
                bulletStyle: "number",
                items: ["Numbered item"],
                position: { area: "right" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    const output = join(tempDir, "bullet-styles.pptx");
    await exportNativePptx({ presentationPath: deckPath, outputPath: output });

    const zip = await readPptxZip(output);
    const slide1Xml = await getSlideXml(zip, 1);
    const slide2Xml = await getSlideXml(zip, 2);

    assert.ok(slide1Xml.includes("Plain line one"));
    assert.ok(
      !slide1Xml.includes("<a:buChar") && !slide1Xml.includes("<a:buAutoNum"),
      "bulletStyle: none must not emit PowerPoint bullet or auto-number XML",
    );
    assert.ok(slide1Xml.includes("<a:buNone/>"), "bulletStyle: none should emit <a:buNone/>");
    assert.ok(slide2Xml.includes("<a:buChar"), "disc bulletStyle should emit <a:buChar");
    assert.ok(slide2Xml.includes("<a:buAutoNum"), "number bulletStyle should emit <a:buAutoNum");
  });

  await t.test("slide image backgrounds embed local images and warn+fallback on missing background image", async () => {
    const sampleImg = resolve("examples/assets/sample-1.jpg");
    const deckPath = join(tempDir, "bg-images.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Background Images Test",
          theme: "dark",
          aspectRatio: "16:9",
        },
        slides: [
          {
            id: "valid-bg",
            layout: "title",
            background: sampleImg,
            elements: [
              {
                type: "text",
                content: "# Photo Background",
                position: { area: "center" },
              },
            ],
          },
          {
            id: "missing-bg",
            layout: "title",
            background: "./does-not-exist-bg.jpg",
            elements: [
              {
                type: "text",
                content: "# Fallback Background",
                position: { area: "center" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    const output = join(tempDir, "bg-images.pptx");
    const result = await exportNativePptx({
      presentationPath: deckPath,
      outputPath: output,
    });

    const zip = await readPptxZip(output);
    const slide1Xml = await getSlideXml(zip, 1);
    const slide2Xml = await getSlideXml(zip, 2);

    assert.ok(
      slide1Xml.includes("<p:bg><p:bgPr><a:blipFill"),
      "valid image background should emit <a:blipFill> in slide XML",
    );
    assert.ok(
      slide2Xml.includes('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F172A"/>'),
      "missing background image should fall back to theme background 0F172A",
    );
    assert.ok(
      result.warnings.some(
        (w) => w.slideIndex === 1 && w.code === "MISSING_BACKGROUND_IMAGE",
      ),
      "should record structured MISSING_BACKGROUND_IMAGE warning",
    );
  });

  await t.test("handles missing images gracefully and returns structured MISSING_IMAGE diagnostics on week-01-course.json", async () => {
    const output = join(tempDir, "week.pptx");
    const result = await exportNativePptx({
      presentationPath: "examples/week-01-course.json",
      outputPath: output,
    });
    assert.ok(existsSync(output), "export should succeed even with missing assets");
    assert.equal(result.outputPath, output);
    assert.ok(result.slideCount > 10);

    const missingImgWarnings = result.warnings.filter(
      (w) => w.code === "MISSING_IMAGE",
    );
    assert.equal(
      missingImgWarnings.length,
      6,
      `expected exactly 6 MISSING_IMAGE warnings on week-01-course.json, got ${missingImgWarnings.length}`,
    );
    for (const w of missingImgWarnings) {
      assert.equal(typeof w.slideIndex, "number");
      assert.equal(typeof w.message, "string");
      assert.ok(w.message.length > 0);
    }
  });

  await t.test("handles data: URIs safely via { data } and degrades cleanly on unreachable remote images without throwing", async () => {
    const sampleBytes = await readFile("examples/assets/sample-1.jpg");
    const jpegDataUri = `data:image/jpeg;base64,${sampleBytes.toString("base64")}`;
    const unreachableUrl = "http://127.0.0.1:1/unreachable-image.png";

    const deckPath = join(tempDir, "remote-and-data-uri.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Data URI & Remote Image Safety",
          theme: "dark",
          aspectRatio: "16:9",
        },
        slides: [
          {
            id: "data-uri-slide",
            layout: "single-column",
            background: jpegDataUri,
            elements: [
              {
                type: "image",
                src: jpegDataUri,
                position: { area: "content" },
              },
              {
                type: "text",
                content: "Raw HTML code <code>$E=mc^2$</code> preserves math syntax.",
                position: { area: "footer" },
              },
            ],
          },
          {
            id: "remote-fail-1",
            layout: "single-column",
            background: unreachableUrl,
            elements: [
              {
                type: "image",
                src: unreachableUrl,
                position: { area: "content" },
              },
            ],
          },
          {
            id: "remote-fail-2",
            layout: "single-column",
            elements: [
              {
                type: "image",
                src: unreachableUrl,
                position: { area: "content" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    const output = join(tempDir, "remote-and-data-uri.pptx");
    const result = await exportNativePptx({
      presentationPath: deckPath,
      outputPath: output,
    });

    const zip = await readPptxZip(output);
    const slide1Xml = await getSlideXml(zip, 1);
    const slide2Xml = await getSlideXml(zip, 2);

    assert.ok(slide1Xml.includes("<p:bg><p:bgPr><a:blipFill"), "data: URI background should embed cleanly");
    assert.ok(slide1Xml.includes("<p:pic>"), "data: URI content image should embed cleanly");
    assert.ok(
      extractTextContent(slide1Xml).includes("$E=mc^2$"),
      "HTML <code>$E=mc^2$</code> should restore raw source rather than leaking placeholder tokens",
    );
    assert.ok(
      slide2Xml.includes('<a:srgbClr val="0F172A"/>'),
      "unreachable remote background should fall back to dark theme background",
    );

    // Cached remote failures should still emit warnings for each affected slide (slide 2 bg+img, slide 3 img)
    assert.ok(
      result.warnings.some((w) => w.slideIndex === 1 && w.code === "BACKGROUND_LOAD_ERROR"),
      "slide 2 should record BACKGROUND_LOAD_ERROR for unreachable remote background",
    );
    assert.ok(
      result.warnings.some((w) => w.slideIndex === 1 && w.code === "IMAGE_LOAD_ERROR"),
      "slide 2 should record IMAGE_LOAD_ERROR for unreachable remote image",
    );
    assert.ok(
      result.warnings.some((w) => w.slideIndex === 2 && w.code === "IMAGE_LOAD_ERROR"),
      "slide 3 should also record IMAGE_LOAD_ERROR even on cached remote failure",
    );
  });

  await t.test("hashes inline SVG data URIs by full content and validates/normalizes malformed and URL-encoded data URIs", async () => {
    // 1x1 valid PNG bytes
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
      "base64",
    );
    const tinyPngPath = join(tempDir, "tiny-stub.png");
    await writeFile(tinyPngPath, tinyPng);

    // Percent-encode every byte of the 1x1 PNG to form a valid URL-encoded data:image/png,... URI
    const urlEncodedPng =
      "data:image/png," +
      Array.from(tinyPng, (b) => `%${b.toString(16).padStart(2, "0")}`).join("");

    // Two same-length SVG data URIs sharing >64 identical prefix chars, differing only in fill color
    const svgPrefix =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100"><rect x="0" y="0" width="100" height="100" fill="';
    const redSvgUri = `data:image/svg+xml;base64,${Buffer.from(`${svgPrefix}#ff0000"/></svg>`).toString("base64")}`;
    const blueSvgUri = `data:image/svg+xml;base64,${Buffer.from(`${svgPrefix}#0000ff"/></svg>`).toString("base64")}`;
    assert.equal(redSvgUri.length, blueSvgUri.length, "fixture SVGs must have identical length");

    const deckPath = join(tempDir, "data-uri-edge-cases.json");
    const deck = {
      presentation: {
        metadata: {
          title: "Data URI Validation & SVG Hash",
          theme: "dark",
          aspectRatio: "16:9",
        },
        slides: [
          {
            id: "svg-hash-slide",
            layout: "two-column",
            elements: [
              { type: "image", src: redSvgUri, position: { area: "left" } },
              { type: "image", src: blueSvgUri, position: { area: "right" } },
            ],
          },
          {
            id: "data-uri-validation-slide",
            layout: "two-column",
            background: "data:image/png;base64,abc",
            elements: [
              {
                type: "image",
                src: "data:image/png;base64,abc",
                position: { area: "left" },
              },
              {
                type: "image",
                src: urlEncodedPng,
                position: { area: "right" },
              },
            ],
          },
        ],
      },
    };
    await writeFile(deckPath, JSON.stringify(deck, null, 2), "utf-8");

    let svgRenderCalls = 0;
    const output = join(tempDir, "data-uri-edge-cases.pptx");
    const result = await exportNativePptx({
      presentationPath: deckPath,
      outputPath: output,
      svgRenderer: async () => {
        svgRenderCalls += 1;
        return { path: tinyPngPath, width: 100, height: 100 };
      },
    });

    assert.equal(
      svgRenderCalls,
      2,
      "same-length inline SVGs differing after char 64 must not collide in svgCache",
    );

    const zip = await readPptxZip(output);
    const slide2Xml = await getSlideXml(zip, 2);

    assert.ok(
      slide2Xml.includes('<a:srgbClr val="0F172A"/>'),
      "malformed base64 background data URI should fall back to theme background",
    );
    assert.ok(
      slide2Xml.includes("<p:pic>"),
      "valid URL-encoded data:image/png,... should normalize and embed cleanly",
    );
    assert.ok(
      result.warnings.some((w) => w.slideIndex === 1 && w.code === "BACKGROUND_LOAD_ERROR"),
      "malformed base64 background data URI should emit BACKGROUND_LOAD_ERROR",
    );
    assert.ok(
      result.warnings.some((w) => w.slideIndex === 1 && w.code === "IMAGE_LOAD_ERROR"),
      "malformed base64 image data URI should emit IMAGE_LOAD_ERROR",
    );
  });

  await t.test("createPptxBrowserRenderers validates invalid LaTeX/SVG and cleans up temp files on close()", async () => {
    if (!hasLocalChrome()) return;

    const renderers = createPptxBrowserRenderers();
    try {
      const validMath = await renderers.mathRenderer({
        latex: "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
        color: "1E293B",
      });
      assert.ok(validMath.path && existsSync(validMath.path), "valid KaTeX render should produce a PNG file");

      const invalidMath = await renderers.mathRenderer({
        latex: "\\invalidcommandthatdoesnotexist{1}",
        color: "1E293B",
      });
      assert.equal(invalidMath.path, null, "invalid LaTeX should fail with throwOnError: true");
      assert.ok(invalidMath.error, "invalid LaTeX should return a diagnostic error message");

      const malformedSvg = await renderers.svgRenderer({
        svgContent: "<not-valid-svg<<<",
        width: 120,
        height: 40,
      });
      assert.equal(malformedSvg.path, null, "malformed SVG should fail naturalWidth check");
      assert.ok(malformedSvg.error, "malformed SVG should return an error message");

      const savedMathPath = validMath.path;
      await renderers.close();
      assert.equal(
        existsSync(savedMathPath),
        false,
        "close() must remove temp directory and generated PNG files",
      );

      // Idempotent close & closed-renderer guard
      await renderers.close();
      const afterClose = await renderers.mathRenderer({ latex: "x^2" });
      assert.equal(afterClose.path, null);
      assert.ok(afterClose.error);
    } finally {
      await renderers.close();
    }
  });
});
