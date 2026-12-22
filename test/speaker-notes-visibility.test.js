import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { validatePresentation } from '../src/validator/index.js';
import { resolveChromeExecutablePath } from '../src/utils/chrome.js';
import { startLocalPresentationServer } from '../src/utils/local-presentation-server.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SECRET_NOTE = 'SECRET PRESENTER NOTE';

let chromeExecutablePath = null;
try {
  chromeExecutablePath = resolveChromeExecutablePath();
} catch {
  chromeExecutablePath = null;
}

function buildTestDeck() {
  return {
    presentation: {
      metadata: {
        title: 'Speaker Notes Privacy Test',
        theme: 'default',
        controls: {
          slideNumbers: true,
          progress: true,
          showNotes: true,
        },
      },
      slides: [
        {
          id: 'slide-1',
          title: 'Public Slide',
          layout: 'single-column',
          speakerNotes: SECRET_NOTE,
          elements: [
            {
              type: 'text',
              content: '# Public Heading\n\nVisible slide body copy.',
            },
          ],
        },
        {
          id: 'slide-2',
          title: 'Second Slide',
          layout: 'single-column',
          speakerNotes: 'Second slide private note.',
          elements: [
            {
              type: 'text',
              content: 'Second slide public copy.',
            },
          ],
        },
      ],
    },
  };
}

test('schema accepts legacy metadata.controls.showNotes: true without errors', () => {
  const result = validatePresentation(buildTestDeck());
  assert.equal(result.valid, true);
  assert.equal(result.errors, null);
});

test('app.js passes showNotes: false unconditionally and styles.css hides Reveal notes overlays', async () => {
  const appSource = await readFile(resolve(REPO_ROOT, 'src/app.js'), 'utf8');
  const stylesSource = await readFile(resolve(REPO_ROOT, 'src/styles.css'), 'utf8');

  const initMatch = appSource.match(/Reveal\.initialize\(\{[\s\S]*?\}\);/);
  assert.ok(initMatch, 'Expected Reveal.initialize({...}) block in src/app.js');
  assert.match(initMatch[0], /\bshowNotes:\s*false\b/);
  assert.doesNotMatch(initMatch[0], /\bcontrols\.showNotes\b/);

  assert.match(
    stylesSource,
    /\.reveal\s+aside\.notes[\s\S]*?\.reveal\s+\.speaker-notes\s*\{[^}]*display:\s*none\s*!important/,
  );
});

test(
  'browser regression: speakerNotes never render in controller or audience views even with controls.showNotes: true, and remain visible in presenter view',
  { skip: !chromeExecutablePath && 'No local Chrome executable found' },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'apb-speaker-notes-'));
    const presentationPath = join(tempDir, 'notes-privacy-deck.json');
    await writeFile(presentationPath, JSON.stringify(buildTestDeck(), null, 2));

    let serverInfo = null;
    let browser = null;

    try {
      serverInfo = await startLocalPresentationServer({
        host: '127.0.0.1',
        open: false,
        port: 0,
        presentationPath,
      });

      browser = await puppeteer.launch({
        executablePath: chromeExecutablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });

      const assertSecretHiddenOnPage = async (url, label) => {
        const page = await browser.newPage();
        try {
          await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
          await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 });
          await page.waitForFunction(
            () =>
              Boolean(window.Reveal) &&
              typeof window.Reveal.isReady === 'function' &&
              window.Reveal.isReady(),
            { timeout: 15000 },
          );

          const check = await page.evaluate((secret) => {
            const speakerNotesEl = document.querySelector('.speaker-notes');
            const speakerNotesHidden =
              !speakerNotesEl ||
              window.getComputedStyle(speakerNotesEl).display === 'none' ||
              window.getComputedStyle(speakerNotesEl).visibility === 'hidden' ||
              speakerNotesEl.getBoundingClientRect().width === 0 ||
              speakerNotesEl.getBoundingClientRect().height === 0;

            const isVisible = (el) => {
              const style = window.getComputedStyle(el);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number(style.opacity) === 0
              ) {
                return false;
              }
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            };

            const visibleMatches = [];
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (!node.nodeValue?.includes(secret)) {
                continue;
              }
              const parent = node.parentElement;
              if (parent && isVisible(parent)) {
                visibleMatches.push(parent.outerHTML.slice(0, 120));
              }
            }

            const revealShowNotesConfig = window.Reveal.getConfig?.().showNotes;
            return { speakerNotesHidden, visibleMatches, revealShowNotesConfig };
          }, SECRET_NOTE);

          assert.equal(
            check.revealShowNotesConfig,
            false,
            `${label}: Reveal config showNotes must be false`,
          );
          assert.equal(
            check.speakerNotesHidden,
            true,
            `${label}: .speaker-notes must be absent or hidden`,
          );
          assert.deepEqual(
            check.visibleMatches,
            [],
            `${label}: secret speaker note must not be visible in DOM`,
          );
        } finally {
          await page.close().catch(() => {});
        }
      };

      const baseUrl = new URL(serverInfo.presentationUrl);
      await assertSecretHiddenOnPage(baseUrl.toString(), 'controller');

      const audienceUrl = new URL(baseUrl.toString());
      audienceUrl.searchParams.set('role', 'audience');
      await assertSecretHiddenOnPage(audienceUrl.toString(), 'audience');

      const presenterUrl = new URL(baseUrl.toString());
      presenterUrl.searchParams.set('role', 'presenter');
      const presenterPage = await browser.newPage();
      try {
        await presenterPage.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
        await presenterPage.goto(presenterUrl.toString(), {
          waitUntil: 'networkidle0',
          timeout: 30000,
        });
        await presenterPage.waitForSelector('[data-presenter-notes]', { timeout: 15000 });
        await presenterPage.waitForFunction(
          (secret) => {
            const notes = document.querySelector('[data-presenter-notes]');
            return Boolean(notes && notes.textContent.includes(secret));
          },
          { timeout: 15000 },
          SECRET_NOTE,
        );

        const presenterText = await presenterPage.$eval(
          '[data-presenter-notes]',
          (el) => el.textContent,
        );
        assert.ok(
          presenterText.includes(SECRET_NOTE),
          'Presenter view must render speakerNotes inside [data-presenter-notes]',
        );
      } finally {
        await presenterPage.close().catch(() => {});
      }
    } finally {
      await browser?.close().catch(() => {});
      await serverInfo?.server?.close().catch(() => {});
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
