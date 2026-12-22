import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { validatePresentation } from '../src/validator/index.js';
import {
  DEFAULT_IMAGE_PLACEHOLDER_SRC,
  createDefaultSlide,
  createDefaultElement,
  reorderSlide,
  addSlide,
  duplicateSlide,
  deleteSlide,
  updateSlideMeta,
  addElement,
  deleteElement,
  moveElement,
  updateElement,
  parseAndValidateDeckJson,
  formatDeckJson,
  createDeckEditorStore,
} from '../src/editor/deck-state.js';

function createBaseDeck() {
  return {
    presentation: {
      metadata: {
        title: 'Editor State Test Deck',
        theme: 'default',
      },
      slides: [
        {
          id: 'intro',
          title: 'Intro',
          layout: 'single-column',
          elements: [
            {
              type: 'text',
              content: '# Welcome',
              style: { color: '#1E293B', fontSize: 'xl' },
              position: { area: 'content', order: 0 },
            },
            {
              type: 'image',
              src: './assets/chart.png',
              alt: 'Quarterly chart',
              position: { area: 'content', order: 1 },
            },
          ],
        },
        {
          id: 'details',
          title: 'Details',
          layout: 'two-column',
          elements: [
            {
              type: 'bullets',
              items: ['Point A', 'Point B'],
              position: { area: 'left', order: 0 },
            },
          ],
        },
      ],
    },
  };
}

function wrapSlides(slides) {
  return {
    presentation: {
      metadata: { title: 'Schema Check' },
      slides,
    },
  };
}

test('createDefaultSlide produces schema-valid slides for all templates', () => {
  const templates = ['single-column', 'two-column', 'title', 'blank'];

  for (const [index, template] of templates.entries()) {
    const slide = createDefaultSlide(template, index);
    assert.equal(slide.layout, template);
    assert.ok(slide.id);

    const validation = validatePresentation(wrapSlides([slide]));
    assert.equal(
      validation.valid,
      true,
      `Template ${template} failed validation: ${JSON.stringify(validation.errors)}`,
    );
  }

  assert.throws(() => createDefaultSlide('unsupported'), /Unknown slide template/);
});

test('createDefaultElement produces schema-valid elements for all 7 types', () => {
  const types = [
    'text',
    'bullets',
    'image',
    'mermaid',
    'callout',
    'code',
    'table',
  ];

  for (const [order, type] of types.entries()) {
    const element = createDefaultElement(type, 'content', order);
    assert.equal(element.type, type);
    assert.deepEqual(element.position, { area: 'content', order });

    const validation = validatePresentation(
      wrapSlides([{ id: `slide-${type}`, elements: [element] }]),
    );
    assert.equal(
      validation.valid,
      true,
      `Element type ${type} failed validation: ${JSON.stringify(validation.errors)}`,
    );
  }

  const imageEl = createDefaultElement('image');
  assert.equal(imageEl.src, DEFAULT_IMAGE_PLACEHOLDER_SRC);
  assert.ok(imageEl.src.startsWith('data:image/svg+xml,'));
  assert.ok(imageEl.alt && imageEl.alt.length > 0);

  assert.throws(() => createDefaultElement('video'), /Unknown element type/);
  assert.throws(() => createDefaultElement('text', 'sidebar'), /Invalid element area/);
});

test('slide CRUD mutations are immutable and maintain schema invariants', () => {
  const original = createBaseDeck();
  const originalJson = JSON.stringify(original);

  // reorderSlide clamps target bounds and leaves input untouched
  const reordered = reorderSlide(original, 0, 99);
  assert.deepEqual(
    reordered.presentation.slides.map((s) => s.id),
    ['details', 'intro'],
  );
  assert.equal(JSON.stringify(original), originalJson);

  // addSlide inserts with unique id after target index
  const added = addSlide(original, 0, 'two-column');
  assert.equal(added.presentation.slides.length, 3);
  assert.equal(added.presentation.slides[1].layout, 'two-column');
  assert.equal(validatePresentation(added).valid, true);

  // duplicateSlide generates unique -copy and -copy-2 IDs
  const dup1 = duplicateSlide(original, 0);
  assert.equal(dup1.presentation.slides[1].id, 'intro-copy');
  const dup2 = duplicateSlide(dup1, 0);
  assert.equal(dup2.presentation.slides[1].id, 'intro-copy-2');
  const ids = dup2.presentation.slides.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(validatePresentation(dup2).valid, true);

  // deleteSlide works when > 1 slide and throws on the last slide
  const shortened = deleteSlide(original, 1);
  assert.equal(shortened.presentation.slides.length, 1);
  assert.throws(() => deleteSlide(shortened, 0), /last remaining slide/i);

  // updateSlideMeta strips empty optional fields cleanly
  const withBg = updateSlideMeta(original, 0, {
    background: '#F8FAFC',
    transition: 'fade',
    duration: 5,
    speakerNotes: 'Say hello',
    title: 'Updated Intro',
  });
  assert.equal(withBg.presentation.slides[0].background, '#F8FAFC');
  assert.equal(withBg.presentation.slides[0].transition, 'fade');
  assert.equal(withBg.presentation.slides[0].duration, 5);
  assert.equal(validatePresentation(withBg).valid, true);

  const cleared = updateSlideMeta(withBg, 0, {
    background: '',
    transition: null,
    duration: '',
    speakerNotes: '',
    ignoredField: 'should-not-stick',
  });
  const slide0 = cleared.presentation.slides[0];
  assert.equal('background' in slide0, false);
  assert.equal('transition' in slide0, false);
  assert.equal('duration' in slide0, false);
  assert.equal('speakerNotes' in slide0, false);
  assert.equal('ignoredField' in slide0, false);
  assert.equal(slide0.title, 'Updated Intro');
  assert.equal(validatePresentation(cleared).valid, true);

  assert.equal(JSON.stringify(original), originalJson);
});

test('element CRUD mutations handle ordering, required fields, and empty style.color', () => {
  const original = createBaseDeck();
  const originalJson = JSON.stringify(original);

  // addElement increments order within matching area
  const withCallout = addElement(original, 0, 'callout', 'content');
  assert.equal(withCallout.presentation.slides[0].elements.length, 3);
  assert.deepEqual(
    withCallout.presentation.slides[0].elements[2].position,
    { area: 'content', order: 2 },
  );
  assert.equal(validatePresentation(withCallout).valid, true);

  // moveElement reorders elements and clamps bounds
  const moved = moveElement(withCallout, 0, 2, -5);
  assert.equal(moved.presentation.slides[0].elements[0].type, 'callout');
  assert.equal(moved.presentation.slides[0].elements[1].type, 'text');
  assert.equal(moved.presentation.slides[0].elements[2].type, 'image');

  // updateElement preserves required fields, ignores type override, and strips empty style.color
  const updated = updateElement(original, 0, 0, {
    type: 'code',
    style: { color: '', fontSize: 'large' },
    caption: '',
  });
  const textEl = updated.presentation.slides[0].elements[0];
  assert.equal(textEl.type, 'text');
  assert.equal(textEl.content, '# Welcome');
  assert.deepEqual(textEl.style, { fontSize: 'large' });
  assert.equal('color' in textEl.style, false);
  assert.equal('caption' in textEl, false);
  assert.equal(validatePresentation(updated).valid, true);

  // Clearing all style fields removes the empty style object cleanly
  const clearedStyle = updateElement(updated, 0, 0, {
    style: { fontSize: '' },
  });
  assert.equal('style' in clearedStyle.presentation.slides[0].elements[0], false);
  assert.equal(validatePresentation(clearedStyle).valid, true);

  // deleteElement removes the target element
  const deleted = deleteElement(withCallout, 0, 1);
  assert.equal(deleted.presentation.slides[0].elements.length, 2);
  assert.deepEqual(
    deleted.presentation.slides[0].elements.map((e) => e.type),
    ['text', 'callout'],
  );

  assert.equal(JSON.stringify(original), originalJson);
});

test('parseAndValidateDeckJson handles syntax errors, schema errors, and valid JSON', () => {
  const syntaxFail = parseAndValidateDeckJson('{ bad json');
  assert.equal(syntaxFail.ok, false);
  assert.ok(syntaxFail.parseError);
  assert.equal(syntaxFail.validation, null);

  const schemaFail = parseAndValidateDeckJson(
    JSON.stringify({ presentation: { metadata: {}, slides: [] } }),
  );
  assert.equal(schemaFail.ok, false);
  assert.equal(schemaFail.parseError, null);
  assert.equal(schemaFail.validation.valid, false);
  assert.ok(schemaFail.validation.errors.length > 0);

  const validDeck = createBaseDeck();
  const formatted = formatDeckJson(validDeck);
  assert.ok(formatted.endsWith('\n'));
  const okResult = parseAndValidateDeckJson(formatted);
  assert.equal(okResult.ok, true);
  assert.deepEqual(okResult.deck, validDeck);
  assert.equal(okResult.validation.valid, true);
});

test('createDeckEditorStore manages undo/redo, maxHistory, subscribers, and invalid replacements', () => {
  const initial = createBaseDeck();
  const initialSnapshot = JSON.stringify(initial);
  const store = createDeckEditorStore(initial, { maxHistory: 2 });

  const notifications = [];
  const unsubscribe = store.subscribe((state) => {
    notifications.push(state.canonicalDeck.presentation.slides.length);
  });

  assert.equal(store.canUndo(), false);
  assert.equal(store.canRedo(), false);
  assert.equal(store.getState().dirty, false);

  // Mutate 3 times with maxHistory = 2
  store.applyMutation((deck) => addSlide(deck, 1, 'single-column'));
  store.applyMutation((deck) => addSlide(deck, 2, 'blank'));
  store.applyMutation((deck) => addSlide(deck, 3, 'title'));

  assert.equal(store.getState().canonicalDeck.presentation.slides.length, 5);
  assert.equal(store.getState().historySize, 2);
  assert.equal(store.getState().dirty, true);
  assert.equal(store.canUndo(), true);
  assert.equal(store.canRedo(), false);

  // Undo twice (capped at maxHistory)
  assert.equal(store.undo(), true);
  assert.equal(store.getState().canonicalDeck.presentation.slides.length, 4);
  assert.equal(store.canRedo(), true);

  assert.equal(store.undo(), true);
  assert.equal(store.getState().canonicalDeck.presentation.slides.length, 3);
  assert.equal(store.undo(), false);

  // Redo once
  assert.equal(store.redo(), true);
  assert.equal(store.getState().canonicalDeck.presentation.slides.length, 4);

  // New mutation clears redo branch
  store.applyMutation((deck) => updateSlideMeta(deck, 0, { title: 'Edited' }));
  assert.equal(store.canRedo(), false);

  // Invalid replacement (syntax and schema) preserves last valid state
  const beforeInvalid = store.exportJsonString();
  const badSyntax = store.replaceDeck('{ invalid');
  assert.equal(badSyntax.ok, false);
  assert.ok(badSyntax.parseError);
  assert.equal(store.exportJsonString(), beforeInvalid);

  const badSchema = store.replaceDeck({ presentation: { metadata: {}, slides: [] } });
  assert.equal(badSchema.ok, false);
  assert.equal(badSchema.validation.valid, false);
  assert.equal(store.exportJsonString(), beforeInvalid);

  // Initial object passed in was never mutated
  assert.equal(JSON.stringify(initial), initialSnapshot);

  // Unsubscribe stops further notifications
  const countBeforeUnsub = notifications.length;
  unsubscribe();
  store.applyMutation((deck) => updateSlideMeta(deck, 0, { title: 'After Unsub' }));
  assert.equal(notifications.length, countBeforeUnsub);
});

test('store rejects blob: URLs and preserves portable relative asset paths in JSON and .apb exports', async () => {
  const blobDeck = createBaseDeck();
  blobDeck.presentation.slides[0].elements[1].src = 'blob:http://localhost:3000/abc-123';
  assert.throws(() => createDeckEditorStore(blobDeck), /blob:/i);

  const deck = createBaseDeck();
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const store = createDeckEditorStore(deck, {
    assetContext: {
      jsonRelativePath: 'presentation.json',
      filesByPath: new Map([['assets/chart.png', pngBytes]]),
    },
  });

  // Attempting to introduce a blob URL via replaceDeck is rejected without corrupting state
  const rejected = store.replaceDeck(blobDeck);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.validation.errors[0].code, 'non-portable-blob-url');

  // exportJsonString preserves relative path and has zero blob: URLs
  const jsonOutput = store.exportJsonString();
  assert.ok(jsonOutput.includes('"./assets/chart.png"'));
  assert.equal(jsonOutput.includes('blob:'), false);

  // exportArchiveBuffer produces a valid .apb zip with bundled asset and relative path
  const archive = await store.exportArchiveBuffer({
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.ok(archive.buffer instanceof Uint8Array);
  assert.equal(archive.assetCount, 1);
  assert.deepEqual(archive.missingAssets, []);

  const zip = await JSZip.loadAsync(archive.buffer);
  const packedJson = await zip.file('presentation.json').async('string');
  assert.ok(packedJson.includes('"./assets/chart.png"'));
  assert.equal(packedJson.includes('blob:'), false);
  const packedAsset = await zip.file('assets/chart.png').async('uint8array');
  assert.deepEqual(packedAsset, pngBytes);
});
