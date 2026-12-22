import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import puppeteer from 'puppeteer-core';
import {
  buildPresentation,
  exportPresentation,
  packPresentation,
} from '../src/index.js';
import { resolveChromeExecutablePath } from '../src/utils/chrome.js';
import { resolveFfmpegExecutablePath } from '../src/utils/ffmpeg.js';
import {
  parseDeckArchive,
  rewriteImportedPresentationAssetPaths,
} from '../src/utils/local-deck.js';
import { startLocalPresentationServer } from '../src/utils/local-presentation-server.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..');
const examplesDir = join(repoRoot, 'examples');
const tempDir = mkdtempSync(join(tmpdir(), 'apb-platform-e2e-'));

function tryResolveChrome() {
  try {
    return resolveChromeExecutablePath();
  } catch {
    return null;
  }
}

function tryResolveFfmpeg() {
  try {
    return resolveFfmpegExecutablePath();
  } catch {
    return null;
  }
}

const chromePath = tryResolveChrome();
const ffmpegPath = tryResolveFfmpeg();

async function closeServerSafely(runtime) {
  try {
    runtime?.server?.httpServer?.closeAllConnections?.();
    await runtime?.server?.close();
  } catch (error) {
    console.warn(`Server cleanup warning: ${error.message}`);
  }
}

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('platform-v1 end-to-end smoke suite', () => {
  test('renderer emits data-background-image for blob: and data:image/ backgrounds only', () => {
    const dataUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const blobUrl = 'blob:http://localhost:3000/abc-123';

    const built = buildPresentation({
      presentation: {
        metadata: { title: 'Background Seam Test', theme: 'default' },
        slides: [
          {
            id: 'blob-bg',
            background: blobUrl,
            elements: [{ type: 'text', content: 'Blob background' }],
          },
          {
            id: 'data-bg',
            background: dataUri,
            elements: [{ type: 'text', content: 'Data URI background' }],
          },
          {
            id: 'hex-bg',
            background: '#0f172a',
            elements: [{ type: 'text', content: 'Hex background' }],
          },
          {
            id: 'path-bg',
            background: './bg.png',
            elements: [{ type: 'text', content: 'Relative path background' }],
          },
        ],
      },
    });

    assert.match(
      built.slidesHTML,
      new RegExp(`<section id="blob-bg"[^>]*data-background-image="${blobUrl}"`),
    );
    assert.doesNotMatch(
      built.slidesHTML,
      /<section id="blob-bg"[^>]*\sdata-background="/,
    );

    assert.match(
      built.slidesHTML,
      /<section id="data-bg"[^>]*data-background-image="data:image\/png;base64,/,
    );
    assert.doesNotMatch(
      built.slidesHTML,
      /<section id="data-bg"[^>]*\sdata-background="/,
    );

    assert.match(
      built.slidesHTML,
      /<section id="hex-bg"[^>]*\sdata-background="#0f172a"/,
    );
    assert.doesNotMatch(
      built.slidesHTML,
      /<section id="hex-bg"[^>]*data-background-image="/,
    );

    assert.match(
      built.slidesHTML,
      /<section id="path-bg"[^>]*\sdata-background="\.\/bg\.png"/,
    );
    assert.doesNotMatch(
      built.slidesHTML,
      /<section id="path-bg"[^>]*data-background-image="/,
    );
  });

  test('apb CLI --help advertises pack, shoot, and all export formats', () => {
    const output = execFileSync(process.execPath, ['bin/apb.js', '--help'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
    });

    assert.match(output, /\bpack\b/);
    assert.match(output, /\bshoot\b/);
    assert.match(output, /pdf\/pptx\/html\/mp4\/webm\/zip\/apb/);
  });

  test('portable .apb pack and import round-trip resolves all assets cleanly', async () => {
    const archivePath = join(tempDir, 'image-demo.apb');
    const packed = await packPresentation({
      presentationPath: join(examplesDir, 'image-demo.json'),
      outputPath: archivePath,
    });

    assert.ok(packed.assetCount > 0, 'expected image-demo to bundle assets');
    assert.equal(packed.missingAssets.length, 0);

    const archiveBytes = readFileSync(archivePath);
    const parsedArchive = await parseDeckArchive(archiveBytes);
    assert.ok(parsedArchive.entryJsonPath);

    const jsonFile = parsedArchive.filesByPath.get(parsedArchive.entryJsonPath);
    assert.ok(jsonFile, 'archive entry JSON must exist');
    const importedData = JSON.parse(await jsonFile.text());

    let urlCounter = 0;
    const rewritten = rewriteImportedPresentationAssetPaths(importedData, {
      filesByPath: parsedArchive.filesByPath,
      jsonRelativePath: parsedArchive.entryJsonPath,
      createObjectUrl: () => `blob:http://localhost/e2e-${++urlCounter}`,
    });

    assert.equal(rewritten.unresolvedAssets.length, 0);
    assert.ok(rewritten.objectUrls.length > 0);

    // Also exercise blob: slide background compatibility in the built HTML
    rewritten.presentationData.presentation.slides[0].background =
      'blob:http://localhost/e2e-bg';
    const built = buildPresentation(rewritten.presentationData);
    assert.match(
      built.slidesHTML,
      /data-background-image="blob:http:\/\/localhost\/e2e-bg"/,
    );
  });

  test('standalone HTML export inlines KaTeX fonts, has no external links, and opens offline', async (t) => {
    const outputPath = join(tempDir, 'markdown-math-demo.html');
    await exportPresentation({
      format: 'html',
      presentationPath: join(examplesDir, 'markdown-math-demo.json'),
      outputPath,
    });

    const html = readFileSync(outputPath, 'utf-8');
    assert.match(html, /class="[^"]*\bkatex\b/);
    assert.match(html, /data:font\/woff2;base64,/);
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i);
    assert.doesNotMatch(html, /<link\b[^>]*\bhref=/i);

    if (!chromePath) {
      t.skip('Chrome executable unavailable');
      return;
    }

    let browser;
    try {
      browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--hide-scrollbars',
        ],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 720 });
      await page.setOfflineMode(true);
      const docUrl = pathToFileURL(outputPath).toString();
      const unexpectedRequests = [];
      page.on('request', (request) => {
        const url = request.url();
        if (url !== docUrl && !url.startsWith('data:')) {
          unexpectedRequests.push(url);
        }
      });
      await page.goto(docUrl, {
        waitUntil: 'load',
      });
      assert.deepEqual(
        unexpectedRequests,
        [],
        `expected zero non-data: requests in offline standalone HTML, got: ${unexpectedRequests.join(', ')}`,
      );

      await page.keyboard.press('Escape');
      await page.waitForSelector('.overview-card', { timeout: 5000 });
      const cardCount = await page.evaluate(
        () => document.querySelectorAll('.overview-card').length,
      );
      assert.equal(cardCount, 3, 'expected 3 overview cards in standalone HTML');
    } finally {
      await browser?.close();
    }
  });

  test('native PPTX export preserves dark theme background color', async () => {
    const outputPath = join(tempDir, 'theme-showcase-dark.pptx');
    await exportPresentation({
      format: 'pptx',
      presentationPath: join(examplesDir, 'theme-showcase-dark.json'),
      outputPath,
    });

    assert.ok(statSync(outputPath).size > 0);
    const zip = await JSZip.loadAsync(readFileSync(outputPath));
    const slideEntries = Object.keys(zip.files).filter((name) =>
      /^ppt\/slides\/slide\d+\.xml$/.test(name),
    );
    assert.ok(slideEntries.length > 0, 'expected PPTX slide XML entries');

    for (const entry of slideEntries) {
      const xml = await zip.files[entry].async('string');
      assert.match(
        xml,
        /<p:bg>[\s\S]*?<a:srgbClr val="0F172A"[\s\S]*?<\/p:bg>/i,
        `expected dark background 0F172A inside <p:bg> in ${entry}`,
      );
    }
  });

  test('PDF export produces a valid PDF document', async (t) => {
    if (!chromePath) {
      t.skip('Chrome executable unavailable');
      return;
    }

    const outputPath = join(tempDir, 'hello-world.pdf');
    await exportPresentation({
      format: 'pdf',
      presentationPath: join(examplesDir, 'hello-world.json'),
      outputPath,
      host: '127.0.0.1',
      port: 0,
      waitMs: 100,
      chromePath,
    });

    const bytes = readFileSync(outputPath);
    assert.ok(bytes.length > 100, 'expected non-empty PDF output');
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
  });

  test('MP4 video export produces a non-empty playable MP4 container', async (t) => {
    if (!chromePath || !ffmpegPath) {
      t.skip('Chrome or ffmpeg unavailable');
      return;
    }

    const outputPath = join(tempDir, 'hello-world.mp4');
    await exportPresentation({
      format: 'mp4',
      presentationPath: join(examplesDir, 'hello-world.json'),
      outputPath,
      host: '127.0.0.1',
      port: 0,
      waitMs: 100,
      slideDuration: 1,
      transitionDuration: 0.2,
      fps: 15,
      width: 640,
      height: 360,
      chromePath,
      ffmpegPath,
    });

    const bytes = readFileSync(outputPath);
    assert.ok(bytes.length > 1024, 'expected non-empty MP4 output');
    assert.equal(bytes.subarray(4, 8).toString('latin1'), 'ftyp');
  });

  test('live viewer opens overview grid, hot-reloads from companion editor, and hides speaker notes', async (t) => {
    if (!chromePath) {
      t.skip('Chrome executable unavailable');
      return;
    }

    const deck = JSON.parse(
      readFileSync(join(examplesDir, 'hello-world.json'), 'utf-8'),
    );
    const notesSecret = 'E2E_INTERNAL_SPEAKER_NOTE_TOKEN_42';
    const dataBgUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    deck.presentation.metadata.controls = { showNotes: true };
    deck.presentation.slides[0].speakerNotes = notesSecret;
    deck.presentation.slides[0].background = dataBgUri;

    const deckPath = join(tempDir, 'live-viewer-deck.json');
    writeFileSync(deckPath, JSON.stringify(deck, null, 2), 'utf-8');

    let runtime;
    let browser;
    try {
      runtime = await startLocalPresentationServer({
        host: '127.0.0.1',
        port: 0,
        presentationPath: deckPath,
      });

      browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--hide-scrollbars',
        ],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 720 });
      await page.goto(runtime.presentationUrl, { waitUntil: 'load' });
      await page.waitForFunction(
        () => Boolean(window.Reveal && window.Reveal.isReady?.()),
        { timeout: 20000 },
      );

      // Speaker notes must not render visibly on the public view even when showNotes is true
      const visibleText = await page.evaluate(() => document.body.innerText);
      assert.equal(
        visibleText.includes(notesSecret),
        false,
        'speaker notes must stay hidden on public view',
      );
      const visibleNotesEl = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.speaker-notes, aside.notes'));
        return nodes.some((node) => {
          const style = window.getComputedStyle(node);
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            node.getBoundingClientRect().height > 0
          );
        });
      });
      assert.equal(visibleNotesEl, false, 'speaker notes element must not be visible');

      // data:image/png slide background renders on Reveal.js slide background content
      const slideBgImage = await page.evaluate(() => {
        const bgEl = document.querySelector(
          '.backgrounds .slide-background .slide-background-content',
        );
        return bgEl ? window.getComputedStyle(bgEl).backgroundImage : 'none';
      });
      assert.match(
        slideBgImage,
        /url\("?data:image\/png;base64,/i,
        `expected data:image/png background on .slide-background-content, got: ${slideBgImage}`,
      );

      // Escape opens the responsive overview grid
      await page.keyboard.press('Escape');
      await page.waitForFunction(
        () =>
          document
            .getElementById('slide-overview-overlay')
            ?.getAttribute('aria-hidden') === 'false',
        { timeout: 5000 },
      );
      const overviewCount = await page.evaluate(
        () => document.querySelectorAll('#slide-overview-overlay .overview-card').length,
      );
      assert.equal(overviewCount, deck.presentation.slides.length);

      // Matching overview thumbnail viewport also preserves the data:image/png background
      const overviewBgImage = await page.evaluate(() => {
        const viewport = document.querySelector(
          '#slide-overview-overlay .overview-card[data-slide-index="0"] .overview-thumb-viewport',
        );
        return viewport
          ? window.getComputedStyle(viewport).backgroundImage
          : 'none';
      });
      assert.match(
        overviewBgImage,
        /url\("?data:image\/png;base64,/i,
        `expected data:image/png background on overview thumbnail viewport, got: ${overviewBgImage}`,
      );

      // Escape closes the overview grid
      await page.keyboard.press('Escape');
      await page.waitForFunction(
        () =>
          document
            .getElementById('slide-overview-overlay')
            ?.getAttribute('aria-hidden') === 'true',
        { timeout: 5000 },
      );

      // E opens the Companion Editor drawer
      await page.keyboard.press('e');
      await page.waitForFunction(
        () =>
          document
            .getElementById('companion-editor-drawer')
            ?.getAttribute('aria-hidden') === 'false',
        { timeout: 5000 },
      );

      // Editing the first text element hot-reloads the slide DOM
      const selector =
        '#companion-editor-drawer textarea[data-element-index="0"][data-element-field="content"]';
      await page.waitForSelector(selector, { timeout: 5000 });
      const updatedHeading = 'E2E Live Edited Title';
      await page.evaluate(
        (sel, nextValue) => {
          const textarea = document.querySelector(sel);
          textarea.value = `# ${nextValue}`;
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
          textarea.dispatchEvent(new Event('change', { bubbles: true }));
        },
        selector,
        updatedHeading,
      );

      await page.waitForFunction(
        (expected) =>
          document.querySelector('.slides section')?.textContent?.includes(expected),
        { timeout: 5000 },
        updatedHeading,
      );
    } finally {
      await closeServerSafely(runtime);
      await browser?.close();
    }
  });
});
