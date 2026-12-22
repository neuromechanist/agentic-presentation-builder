import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { buildPresentation } from '../src/index.js';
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

test('createDefaultSlide produces schema-valid slides for all templates and renders starter text', () => {
  const templates = ['single-column', 'two-column', 'title', 'blank'];
  const expectedSnippets = {
    'single-column': 'New Slide',
    'two-column': 'Left Column',
    title: 'Presentation Title',
    blank: '',
  };

  for (const [index, template] of templates.entries()) {
    const slide = createDefaultSlide(template, index);
    assert.equal(slide.layout, template);
    assert.ok(slide.id);

    const deck = wrapSlides([slide]);
    const validation = validatePresentation(deck);
    assert.equal(
      validation.valid,
      true,
      `Template ${template} failed validation: ${JSON.stringify(validation.errors)}`,
    );

    const built = buildPresentation(deck);
    if (template === 'title') {
      assert.deepEqual(
        slide.elements.map((el) => [el.position.area, el.position.order]),
        [
          ['center', 0],
          ['center', 1],
        ],
      );
      assert.ok(built.slidesHTML.includes('Presentation Title'));
      assert.ok(built.slidesHTML.includes('Add a subtitle or presenter details'));
    } else if (expectedSnippets[template]) {
      assert.ok(
        built.slidesHTML.includes(expectedSnippets[template]),
        `Template ${template} missing rendered text "${expectedSnippets[template]}"`,
      );
    }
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

  // addSlide inserts with unique id after target index, and null appends
  const added = addSlide(original, 0, 'two-column');
  assert.equal(added.presentation.slides.length, 3);
  assert.equal(added.presentation.slides[1].layout, 'two-column');
  assert.equal(validatePresentation(added).valid, true);

  const appendedNull = addSlide(original, null, 'blank');
  assert.equal(appendedNull.presentation.slides.length, 3);
  assert.equal(appendedNull.presentation.slides[2].layout, 'blank');

  // updateSlideMeta rejects duplicate IDs belonging to another slide
  assert.throws(
    () => updateSlideMeta(original, 0, { id: 'details' }),
    /Duplicate slide id/,
  );

  // updateSlideMeta remaps stranded element areas when layout changes
  const toTwoCol = updateSlideMeta(original, 0, { layout: 'two-column' });
  assert.deepEqual(
    toTwoCol.presentation.slides[0].elements.map((e) => [
      e.position.area,
      e.position.order,
    ]),
    [
      ['left', 0],
      ['left', 1],
    ],
  );
  const toTitle = updateSlideMeta(toTwoCol, 0, { layout: 'title' });
  assert.deepEqual(
    toTitle.presentation.slides[0].elements.map((e) => e.position.area),
    ['center', 'center'],
  );
  const backToSingle = updateSlideMeta(toTwoCol, 0, { layout: 'single-column' });
  assert.deepEqual(
    backToSingle.presentation.slides[0].elements.map((e) => e.position.area),
    ['content', 'content'],
  );

  // Switching single-column slide with a header element to title remaps header -> center and renders it
  const withHeaderDeck = wrapSlides([
    {
      id: 'hdr-slide',
      layout: 'single-column',
      elements: [
        {
          type: 'text',
          content: 'Surviving Header Text',
          position: { area: 'header', order: 10 },
        },
        {
          type: 'text',
          content: 'Second By Order',
          position: { area: 'content', order: 5 },
        },
        {
          type: 'text',
          content: 'First By Order',
          position: { area: 'content', order: 1 },
        },
      ],
    },
  ]);
  const hdrToTitle = updateSlideMeta(withHeaderDeck, 0, { layout: 'title' });
  assert.deepEqual(
    hdrToTitle.presentation.slides[0].elements.map((e) => [
      e.content,
      e.position.area,
      e.position.order,
    ]),
    [
      ['First By Order', 'center', 0],
      ['Second By Order', 'center', 1],
      ['Surviving Header Text', 'center', 2],
    ],
  );
  const hdrToTitleHtml = buildPresentation(hdrToTitle).slidesHTML;
  assert.ok(hdrToTitleHtml.includes('Surviving Header Text'));
  assert.ok(
    hdrToTitleHtml.indexOf('First By Order') <
      hdrToTitleHtml.indexOf('Second By Order'),
  );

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

  // addElement defaults area from slide layout and rejects incompatible areas
  const twoColWithDefault = addElement(original, 1, 'text');
  assert.equal(
    twoColWithDefault.presentation.slides[1].elements[1].position.area,
    'left',
  );
  assert.throws(
    () => addElement(original, 1, 'text', 'content'),
    /not supported by layout "two-column"/,
  );
  const titleDeck = wrapSlides([createDefaultSlide('title', 0)]);
  const titleWithDefault = addElement(titleDeck, 0, 'text');
  assert.equal(titleWithDefault.presentation.slides[0].elements[2].position.area, 'center');
  assert.throws(
    () => addElement(titleDeck, 0, 'text', 'left'),
    /not supported by layout "title"/,
  );
  assert.throws(
    () => addElement(titleDeck, 0, 'text', 'header'),
    /not supported by layout "title"/,
  );
  assert.throws(
    () => addElement(titleDeck, 0, 'text', 'footer'),
    /not supported by layout "title"/,
  );
  assert.throws(
    () => updateElement(titleDeck, 0, 0, { position: { area: 'header' } }),
    /not supported by layout "title"/,
  );
  assert.throws(
    () => addElement(original, 0, 'text', 'left'),
    /not supported by layout "single-column"/,
  );

  // moveElement reorders elements, clamps bounds, renumbers position.order, and changes rendered order
  const moved = moveElement(withCallout, 0, 2, -5);
  assert.equal(moved.presentation.slides[0].elements[0].type, 'callout');
  assert.equal(moved.presentation.slides[0].elements[1].type, 'text');
  assert.equal(moved.presentation.slides[0].elements[2].type, 'image');
  assert.deepEqual(
    moved.presentation.slides[0].elements.map((e) => e.position.order),
    [0, 1, 2],
  );
  const movedHtml = buildPresentation(moved).slidesHTML;
  assert.ok(
    movedHtml.indexOf('Add important context or a takeaway here.') <
      movedHtml.indexOf('Welcome'),
  );

  // moveElement preserves explicit position.order on untouched areas
  const multiAreaDeck = wrapSlides([
    {
      id: 'multi',
      layout: 'single-column',
      elements: [
        { type: 'text', content: 'Header A', position: { area: 'header', order: 10 } },
        { type: 'text', content: 'Content 1', position: { area: 'content', order: 0 } },
        { type: 'text', content: 'Content 2', position: { area: 'content', order: 1 } },
      ],
    },
  ]);
  const movedContent = moveElement(multiAreaDeck, 0, 2, 1);
  assert.equal(movedContent.presentation.slides[0].elements[0].position.order, 10);
  assert.deepEqual(
    movedContent.presentation.slides[0].elements.slice(1).map((e) => [e.content, e.position.order]),
    [
      ['Content 2', 0],
      ['Content 1', 1],
    ],
  );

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

test('parseAndValidateDeckJson and store handle malformed JSON safely without throwing', () => {
  const malformedDecks = [
    { presentation: { metadata: { title: 'Bad' }, slides: {} } },
    { presentation: { metadata: { title: 'Bad' }, slides: [null] } },
    { presentation: { metadata: { title: 'Bad' }, slides: [{ elements: {} }] } },
    { presentation: { metadata: { title: 'Bad' }, slides: [{ elements: [null] }] } },
    {
      presentation: {
        metadata: { title: 'Bad' },
        slides: [{ elements: [{ type: 'text', content: 5 }] }],
      },
    },
    {
      presentation: {
        metadata: { title: 'Bad' },
        slides: [{ elements: [{ type: 'text', content: null }] }],
      },
    },
  ];

  const store = createDeckEditorStore(createBaseDeck());
  for (const malformed of malformedDecks) {
    const parsed = parseAndValidateDeckJson(JSON.stringify(malformed));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.validation.valid, false);
    assert.ok(parsed.validation.errors.length > 0);

    const replaced = store.replaceDeck(malformed);
    assert.equal(replaced.ok, false);
    assert.equal(replaced.validation.valid, false);

    const mutated = store.applyMutation(() => malformed);
    assert.equal(mutated.ok, false);
    assert.equal(mutated.validation.valid, false);
  }
});

test('createDeckEditorStore manages undo/redo, maxHistory, subscribers, markSaved, replaceDeck, and invalid mutations', () => {
  const initial = createBaseDeck();
  const initialSnapshot = JSON.stringify(initial);
  const store = createDeckEditorStore(initial, { maxHistory: 2 });

  const notifications = [];
  const throwingListener = () => {
    throw new Error('subscriber boom');
  };
  const unsubscribeThrow = store.subscribe(throwingListener);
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

  // markSaved clears dirty; editing sets dirty; undo back to saved baseline clears dirty
  store.markSaved();
  assert.equal(store.getState().dirty, false);

  store.applyMutation((deck) => updateSlideMeta(deck, 0, { title: 'Edited' }));
  assert.equal(store.getState().dirty, true);
  assert.equal(store.canRedo(), false);
  assert.equal(store.undo(), true);
  assert.equal(store.getState().dirty, false);

  // No-op applyMutation leaves history untouched
  const historyBeforeNoop = store.getState().historySize;
  const noopMut = store.applyMutation((deck) => reorderSlide(deck, 0, 0));
  assert.equal(noopMut.ok, true);
  assert.equal(noopMut.changed, false);
  assert.equal(store.getState().historySize, historyBeforeNoop);

  // Invalid applyMutation preserves state and history
  const badMut = store.applyMutation((deck) => {
    deck.presentation.metadata.title = '';
    return deck;
  });
  assert.equal(badMut.ok, false);
  assert.equal(badMut.changed, false);
  assert.equal(store.getState().historySize, historyBeforeNoop);

  // Successful replaceDeck (object + JSON string) and no-op replaceDeck
  const replacementObj = addSlide(createBaseDeck(), 1, 'blank');
  const repObjResult = store.replaceDeck(replacementObj);
  assert.equal(repObjResult.ok, true);
  assert.equal(repObjResult.changed, true);
  assert.equal(store.getState().canonicalDeck.presentation.slides.length, 3);

  const repNoop = store.replaceDeck(replacementObj);
  assert.equal(repNoop.ok, true);
  assert.equal(repNoop.changed, false);

  const replacementStr = formatDeckJson(
    updateSlideMeta(replacementObj, 0, { title: 'From JSON String' }),
  );
  const repStrResult = store.replaceDeck(replacementStr);
  assert.equal(repStrResult.ok, true);
  assert.equal(repStrResult.changed, true);
  assert.equal(store.getState().canonicalDeck.presentation.slides[0].title, 'From JSON String');

  assert.equal(store.undo(), true);
  assert.equal(store.getState().canonicalDeck.presentation.slides[0].title, 'Intro');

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
  unsubscribeThrow();
  unsubscribe();
  store.applyMutation((deck) => updateSlideMeta(deck, 0, { title: 'After Unsub' }));
  assert.equal(notifications.length, countBeforeUnsub);
});

test('store and validator reject blob: URLs in URL fields, CSS url(), and markdown', async () => {
  const blobDeck = createBaseDeck();
  blobDeck.presentation.slides[0].elements[1].src = 'blob:http://localhost:3000/abc-123';
  assert.throws(() => createDeckEditorStore(blobDeck), /blob:/i);

  const cssBlobDeck = createBaseDeck();
  cssBlobDeck.presentation.slides[0].background = "url('blob:http://localhost:3000/bg-1')";
  assert.equal(parseAndValidateDeckJson(JSON.stringify(cssBlobDeck)).ok, false);

  const markdownBlobDeck = createBaseDeck();
  markdownBlobDeck.presentation.slides[0].elements[0].content =
    '![Leak](blob:null/deadbeef-1234)';
  assert.equal(parseAndValidateDeckJson(JSON.stringify(markdownBlobDeck)).ok, false);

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

test('src/editor/deck-state.js has zero node:* imports', async () => {
  const source = await readFile(
    new URL('../src/editor/deck-state.js', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /\bfrom\s+['"]node:|\bimport\s*\(\s*['"]node:/);
});
