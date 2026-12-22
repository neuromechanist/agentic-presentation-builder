/**
 * Pure, DOM-free deck state and mutation engine for the Companion Editor.
 *
 * All mutation helpers return new cloned decks without mutating their inputs
 * and preserve canonical relative asset paths (no blob: URLs).
 */

import { validatePresentation } from '../validator/index.js';
import { createDeckArchiveBuffer } from '../utils/deck-archive.js';

const VALID_SLIDE_TEMPLATES = new Set([
  'single-column',
  'two-column',
  'title',
  'blank',
]);

const VALID_AREAS = new Set([
  'header',
  'content',
  'footer',
  'left',
  'right',
  'center',
]);

const ALLOWED_SLIDE_META_FIELDS = [
  'id',
  'title',
  'layout',
  'background',
  'transition',
  'speakerNotes',
  'duration',
];

const REQUIRED_ELEMENT_FIELDS = {
  text: new Set(['type', 'content']),
  bullets: new Set(['type', 'items']),
  image: new Set(['type', 'src']),
  mermaid: new Set(['type', 'diagram']),
  callout: new Set(['type', 'content']),
  code: new Set(['type', 'code']),
  table: new Set(['type', 'headers', 'rows']),
};

const NESTED_OBJECT_FIELDS = new Set(['style', 'position', 'animation']);

const PLACEHOLDER_IMAGE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">',
  '<rect width="640" height="360" rx="16" fill="#F1F5F9" stroke="#CBD5E1" stroke-width="4" stroke-dasharray="12 8"/>',
  '<circle cx="240" cy="140" r="28" fill="#94A3B8"/>',
  '<path d="M160 264 L268 176 L348 238 L412 188 L480 264 Z" fill="#94A3B8"/>',
  '<text x="320" y="314" text-anchor="middle" font-family="system-ui, sans-serif" font-size="20" fill="#475569">Image Placeholder</text>',
  '</svg>',
].join('');

export const DEFAULT_IMAGE_PLACEHOLDER_SRC = `data:image/svg+xml,${encodeURIComponent(PLACEHOLDER_IMAGE_SVG)}`;

function cloneValue(value) {
  return structuredClone(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyOptionalValue(value) {
  return value === '' || value === null || value === undefined;
}

function assertDeckStructure(deck) {
  if (
    !isPlainObject(deck) ||
    !isPlainObject(deck.presentation) ||
    !Array.isArray(deck.presentation.slides)
  ) {
    throw new TypeError(
      'Invalid deck structure: expected { presentation: { slides: [...] } }',
    );
  }
}

function assertSlideIndex(slides, index) {
  if (!Number.isInteger(index) || index < 0 || index >= slides.length) {
    throw new RangeError(
      `Slide index out of bounds: ${index} (slides length: ${slides.length})`,
    );
  }
}

function assertElementIndex(elements, index) {
  if (!Number.isInteger(index) || index < 0 || index >= elements.length) {
    throw new RangeError(
      `Element index out of bounds: ${index} (elements length: ${elements.length})`,
    );
  }
}

function clampIndex(index, min, max) {
  if (!Number.isInteger(index)) {
    throw new RangeError(`Expected integer index, got ${index}`);
  }
  return Math.max(min, Math.min(max, index));
}

function getExistingSlideIds(slides) {
  return new Set(slides.map((slide) => slide.id).filter(Boolean));
}

function makeUniqueSlideId(baseId, existingIds) {
  if (!existingIds.has(baseId)) {
    return baseId;
  }

  let counter = 2;
  let candidate = `${baseId}-${counter}`;
  while (existingIds.has(candidate)) {
    counter += 1;
    candidate = `${baseId}-${counter}`;
  }
  return candidate;
}

function makeUniqueSequentialSlideId(preferredNumber, existingIds) {
  const preferred = `slide-${preferredNumber}`;
  if (!existingIds.has(preferred)) {
    return preferred;
  }

  let counter = 1;
  while (existingIds.has(`slide-${counter}`)) {
    counter += 1;
  }
  return `slide-${counter}`;
}

function findBlobUrlPaths(deck) {
  const found = [];
  const isBlobUrl = (value) =>
    typeof value === 'string' && value.trim().toLowerCase().startsWith('blob:');

  const logoSrc = deck?.presentation?.metadata?.branding?.logo?.src;
  if (isBlobUrl(logoSrc)) {
    found.push('/presentation/metadata/branding/logo/src');
  }

  const slides = deck?.presentation?.slides;
  if (Array.isArray(slides)) {
    slides.forEach((slide, slideIndex) => {
      if (isBlobUrl(slide?.background)) {
        found.push(`/presentation/slides/${slideIndex}/background`);
      }
      if (Array.isArray(slide?.elements)) {
        slide.elements.forEach((element, elementIndex) => {
          if (element?.type === 'image' && isBlobUrl(element.src)) {
            found.push(
              `/presentation/slides/${slideIndex}/elements/${elementIndex}/src`,
            );
          }
        });
      }
    });
  }

  return found;
}

function createBlobUrlValidationResult(blobPaths) {
  return {
    valid: false,
    errors: blobPaths.map((path) => ({
      code: 'non-portable-blob-url',
      severity: 'error',
      path,
      message: 'Canonical deck must not contain temporary blob: URLs.',
      suggestion: 'Use a relative asset path (e.g., ./assets/image.png) or a data:/https: URL.',
    })),
    warnings: [],
  };
}

function mergeNestedObjectField(existingObj, patchObj) {
  if (patchObj === null || patchObj === '') {
    return undefined;
  }

  if (!isPlainObject(patchObj)) {
    return cloneValue(patchObj);
  }

  const merged = isPlainObject(existingObj) ? cloneValue(existingObj) : {};

  for (const [key, value] of Object.entries(patchObj)) {
    if (isEmptyOptionalValue(value)) {
      delete merged[key];
    } else {
      merged[key] = cloneValue(value);
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Create a schema-valid starter slide for the given template.
 * @param {'single-column'|'two-column'|'title'|'blank'} [template='single-column']
 * @param {number} [index=0]
 * @returns {object}
 */
export function createDefaultSlide(template = 'single-column', index = 0) {
  if (!VALID_SLIDE_TEMPLATES.has(template)) {
    throw new Error(`Unknown slide template: ${template}`);
  }

  const slideNumber = Number.isInteger(index) && index >= 0 ? index + 1 : 1;
  const id = `slide-${slideNumber}`;

  switch (template) {
    case 'title':
      return {
        id,
        title: 'New Title Slide',
        layout: 'title',
        elements: [
          {
            type: 'text',
            content: '# Presentation Title',
            position: { area: 'header', order: 0 },
            style: {
              fontSize: 'xxl',
              alignment: 'center',
              fontWeight: 'bold',
            },
          },
          {
            type: 'text',
            content: 'Add a subtitle or presenter details',
            position: { area: 'content', order: 0 },
            style: {
              fontSize: 'large',
              alignment: 'center',
            },
          },
        ],
      };

    case 'two-column':
      return {
        id,
        title: `Slide ${slideNumber}`,
        layout: 'two-column',
        elements: [
          {
            type: 'text',
            content: '## Left Column\n\nAdd key points or context here.',
            position: { area: 'left', order: 0 },
          },
          {
            type: 'text',
            content: '## Right Column\n\nAdd supporting details or visuals here.',
            position: { area: 'right', order: 0 },
          },
        ],
      };

    case 'blank':
      return {
        id,
        title: `Slide ${slideNumber}`,
        layout: 'blank',
        elements: [],
      };

    case 'single-column':
    default:
      return {
        id,
        title: `Slide ${slideNumber}`,
        layout: 'single-column',
        elements: [
          {
            type: 'text',
            content: '## New Slide\n\nAdd your content here.',
            position: { area: 'content', order: 0 },
          },
        ],
      };
  }
}

/**
 * Create a schema-valid starter element for any of the 7 supported element types.
 * @param {'text'|'bullets'|'image'|'mermaid'|'callout'|'code'|'table'} type
 * @param {'header'|'content'|'footer'|'left'|'right'|'center'} [area='content']
 * @param {number} [order=0]
 * @returns {object}
 */
export function createDefaultElement(type, area = 'content', order = 0) {
  if (!VALID_AREAS.has(area)) {
    throw new Error(`Invalid element area: ${area}`);
  }

  if (!Number.isInteger(order) || order < 0) {
    throw new RangeError(
      `Element order must be a non-negative integer, got ${order}`,
    );
  }

  const position = { area, order };

  switch (type) {
    case 'text':
      return {
        type: 'text',
        content: 'New text block',
        position,
      };

    case 'bullets':
      return {
        type: 'bullets',
        items: ['First point', 'Second point'],
        bulletStyle: 'disc',
        position,
      };

    case 'image':
      return {
        type: 'image',
        src: DEFAULT_IMAGE_PLACEHOLDER_SRC,
        alt: 'Placeholder image',
        width: '60%',
        position,
      };

    case 'mermaid':
      return {
        type: 'mermaid',
        diagram: 'graph LR\n  A[Start] --> B[End]',
        theme: 'default',
        position,
      };

    case 'callout':
      return {
        type: 'callout',
        calloutType: 'info',
        title: 'Note',
        content: 'Add important context or a takeaway here.',
        position,
      };

    case 'code':
      return {
        type: 'code',
        language: 'javascript',
        code: '// Add code here\nconsole.log(\'Hello, world!\');',
        lineNumbers: true,
        position,
      };

    case 'table':
      return {
        type: 'table',
        headers: ['Column A', 'Column B'],
        rows: [
          ['Value 1', 'Value 2'],
          ['Value 3', 'Value 4'],
        ],
        position,
      };

    default:
      throw new Error(`Unknown element type: ${type}`);
  }
}

/**
 * Return a cloned deck with the slide at fromIndex moved to toIndex (clamped).
 */
export function reorderSlide(deck, fromIndex, toIndex) {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, fromIndex);
  const targetIndex = clampIndex(toIndex, 0, slides.length - 1);

  if (fromIndex === targetIndex) {
    return nextDeck;
  }

  const [moved] = slides.splice(fromIndex, 1);
  slides.splice(targetIndex, 0, moved);
  return nextDeck;
}

/**
 * Insert a new starter slide with a unique ID after afterIndex.
 */
export function addSlide(deck, afterIndex, template = 'single-column') {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  const insertIndex =
    afterIndex === undefined
      ? slides.length
      : clampIndex(afterIndex + 1, 0, slides.length);

  const existingIds = getExistingSlideIds(slides);
  const slide = createDefaultSlide(template, insertIndex);
  slide.id = makeUniqueSequentialSlideId(insertIndex + 1, existingIds);

  slides.splice(insertIndex, 0, slide);
  return nextDeck;
}

/**
 * Deep-clone the slide at index, assign a unique ID (<id>-copy / -copy-2), and insert after it.
 */
export function duplicateSlide(deck, index) {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, index);

  const sourceSlide = slides[index];
  const copy = cloneValue(sourceSlide);
  const existingIds = getExistingSlideIds(slides);
  const baseCopyId = `${sourceSlide.id || `slide-${index + 1}`}-copy`;
  copy.id = makeUniqueSlideId(baseCopyId, existingIds);

  slides.splice(index + 1, 0, copy);
  return nextDeck;
}

/**
 * Remove the slide at index. Throws if it is the only remaining slide.
 */
export function deleteSlide(deck, index) {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, index);

  if (slides.length <= 1) {
    throw new Error('Cannot delete the last remaining slide');
  }

  slides.splice(index, 1);
  return nextDeck;
}

/**
 * Update allowed slide metadata fields, stripping optional keys set to "" / null / undefined.
 */
export function updateSlideMeta(deck, index, patch) {
  assertDeckStructure(deck);
  if (!isPlainObject(patch)) {
    throw new TypeError('Slide metadata patch must be an object');
  }

  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;
  assertSlideIndex(slides, index);

  const slide = slides[index];

  for (const field of ALLOWED_SLIDE_META_FIELDS) {
    if (!Object.hasOwn(patch, field)) {
      continue;
    }

    const value = patch[field];
    if (isEmptyOptionalValue(value)) {
      delete slide[field];
    } else {
      slide[field] = cloneValue(value);
    }
  }

  return nextDeck;
}

/**
 * Append a new starter element to the slide at slideIndex.
 */
export function addElement(deck, slideIndex, type, area = 'content') {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, slideIndex);
  const { elements } = slides[slideIndex];

  const matchingOrders = elements
    .filter((element) => (element.position?.area || 'content') === area)
    .map((element) =>
      Number.isInteger(element.position?.order) ? element.position.order : 0,
    );

  const nextOrder =
    matchingOrders.length === 0 ? 0 : Math.max(...matchingOrders) + 1;

  elements.push(createDefaultElement(type, area, nextOrder));
  return nextDeck;
}

/**
 * Remove the element at elementIndex from the slide at slideIndex.
 */
export function deleteElement(deck, slideIndex, elementIndex) {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, slideIndex);
  const { elements } = slides[slideIndex];
  assertElementIndex(elements, elementIndex);

  elements.splice(elementIndex, 1);
  return nextDeck;
}

/**
 * Move an element within a slide from fromIndex to toIndex (clamped).
 */
export function moveElement(deck, slideIndex, fromIndex, toIndex) {
  assertDeckStructure(deck);
  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, slideIndex);
  const { elements } = slides[slideIndex];
  assertElementIndex(elements, fromIndex);

  const targetIndex = clampIndex(toIndex, 0, elements.length - 1);
  if (fromIndex === targetIndex) {
    return nextDeck;
  }

  const [moved] = elements.splice(fromIndex, 1);
  elements.splice(targetIndex, 0, moved);
  return nextDeck;
}

/**
 * Merge edits into an element, preserving required fields, omitting empty optional fields,
 * and stripping empty-string nested style/position/animation properties (e.g. style.color).
 */
export function updateElement(deck, slideIndex, elementIndex, patch) {
  assertDeckStructure(deck);
  if (!isPlainObject(patch)) {
    throw new TypeError('Element patch must be an object');
  }

  const nextDeck = cloneValue(deck);
  const { slides } = nextDeck.presentation;

  assertSlideIndex(slides, slideIndex);
  const { elements } = slides[slideIndex];
  assertElementIndex(elements, elementIndex);

  const existing = elements[elementIndex];
  const requiredFields =
    REQUIRED_ELEMENT_FIELDS[existing.type] || new Set(['type']);
  const updated = cloneValue(existing);

  for (const [key, value] of Object.entries(patch)) {
    if (key === 'type') {
      continue;
    }

    if (NESTED_OBJECT_FIELDS.has(key)) {
      const merged = mergeNestedObjectField(updated[key], value);
      if (merged === undefined) {
        delete updated[key];
      } else {
        updated[key] = merged;
      }
      continue;
    }

    if (requiredFields.has(key)) {
      if (value !== undefined) {
        updated[key] = cloneValue(value);
      }
      continue;
    }

    if (isEmptyOptionalValue(value)) {
      delete updated[key];
    } else {
      updated[key] = cloneValue(value);
    }
  }

  elements[elementIndex] = updated;
  return nextDeck;
}

/**
 * Safely parse deck JSON text and validate against presentation.schema.json.
 * @param {string} jsonText
 * @returns {{ ok: true, deck: object, validation: object } | { ok: false, parseError: string|null, validation: object|null }}
 */
export function parseAndValidateDeckJson(jsonText) {
  if (typeof jsonText !== 'string') {
    return {
      ok: false,
      parseError: 'Deck JSON must be a string',
      validation: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return {
      ok: false,
      parseError: error.message,
      validation: null,
    };
  }

  const validation = validatePresentation(parsed);
  if (!validation.valid) {
    return {
      ok: false,
      parseError: null,
      validation,
    };
  }

  return {
    ok: true,
    deck: parsed,
    validation,
  };
}

/**
 * Format a deck object as canonical pretty-printed JSON with a trailing newline.
 * @param {object} deck
 * @returns {string}
 */
export function formatDeckJson(deck) {
  return `${JSON.stringify(deck, null, 2)}\n`;
}

/**
 * Stateful Companion Editor controller with immutable snapshots, undo/redo history,
 * live schema validation, and portable JSON / .apb archive export.
 */
export function createDeckEditorStore(
  initialDeck,
  { maxHistory = 50, assetContext = null } = {},
) {
  if (!isPlainObject(initialDeck)) {
    throw new TypeError('initialDeck must be a plain object');
  }

  const initialBlobPaths = findBlobUrlPaths(initialDeck);
  if (initialBlobPaths.length > 0) {
    throw new Error(
      `initialDeck must not contain blob: URLs (${initialBlobPaths.join(', ')})`,
    );
  }

  const historyLimit =
    Number.isFinite(maxHistory) && maxHistory >= 0
      ? Math.floor(maxHistory)
      : 50;

  let canonicalDeck = cloneValue(initialDeck);
  let past = [];
  let future = [];
  let dirty = false;
  let lastValidation = validatePresentation(canonicalDeck);
  const listeners = new Set();

  function pushPast(snapshot) {
    if (historyLimit === 0) {
      return;
    }

    past.push(snapshot);
    if (past.length > historyLimit) {
      past.splice(0, past.length - historyLimit);
    }
  }

  function getState() {
    return {
      canonicalDeck: cloneValue(canonicalDeck),
      dirty,
      lastValidation: cloneValue(lastValidation),
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      historySize: past.length,
      redoSize: future.length,
    };
  }

  function notify() {
    const snapshot = getState();
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  function commitDeck(nextDeck, validation) {
    const previousSnapshot = canonicalDeck;
    canonicalDeck = cloneValue(nextDeck);
    pushPast(previousSnapshot);
    future = [];
    dirty = true;
    lastValidation = validation;
    notify();
  }

  function validateCandidateDeck(candidate) {
    const blobPaths = findBlobUrlPaths(candidate);
    if (blobPaths.length > 0) {
      return createBlobUrlValidationResult(blobPaths);
    }

    return validatePresentation(candidate);
  }

  function applyMutation(mutatorFn) {
    if (typeof mutatorFn !== 'function') {
      throw new TypeError('mutatorFn must be a function');
    }

    const workingCopy = cloneValue(canonicalDeck);
    const nextDeck = mutatorFn(workingCopy);
    const validation = validateCandidateDeck(nextDeck);

    if (!validation.valid) {
      return {
        ok: false,
        changed: false,
        validation,
        state: getState(),
      };
    }

    if (JSON.stringify(nextDeck) === JSON.stringify(canonicalDeck)) {
      return {
        ok: true,
        changed: false,
        validation,
        state: getState(),
      };
    }

    commitDeck(nextDeck, validation);
    return {
      ok: true,
      changed: true,
      validation,
      state: getState(),
    };
  }

  function replaceDeck(nextDeck) {
    let candidate = nextDeck;

    if (typeof nextDeck === 'string') {
      const parsed = parseAndValidateDeckJson(nextDeck);
      if (!parsed.ok) {
        return {
          ok: false,
          parseError: parsed.parseError,
          validation: parsed.validation,
          state: getState(),
        };
      }
      candidate = parsed.deck;
    }

    const validation = validateCandidateDeck(candidate);
    if (!validation.valid) {
      return {
        ok: false,
        parseError: null,
        validation,
        state: getState(),
      };
    }

    commitDeck(candidate, validation);
    return {
      ok: true,
      parseError: null,
      validation,
      state: getState(),
    };
  }

  function undo() {
    if (past.length === 0) {
      return false;
    }

    future.push(canonicalDeck);
    canonicalDeck = past.pop();
    lastValidation = validatePresentation(canonicalDeck);
    dirty = true;
    notify();
    return true;
  }

  function redo() {
    if (future.length === 0) {
      return false;
    }

    pushPast(canonicalDeck);
    canonicalDeck = future.pop();
    lastValidation = validatePresentation(canonicalDeck);
    dirty = true;
    notify();
    return true;
  }

  function canUndo() {
    return past.length > 0;
  }

  function canRedo() {
    return future.length > 0;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }

    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function exportJsonString() {
    return formatDeckJson(canonicalDeck);
  }

  async function exportArchiveBuffer(options = {}) {
    const filesByPath =
      options.filesByPath ?? assetContext?.filesByPath ?? new Map();
    const jsonRelativePath =
      options.jsonRelativePath ??
      assetContext?.jsonRelativePath ??
      'presentation.json';
    const createdAt = options.createdAt ?? new Date().toISOString();

    return createDeckArchiveBuffer({
      presentationData: cloneValue(canonicalDeck),
      filesByPath,
      jsonRelativePath,
      createdAt,
    });
  }

  return {
    getState,
    applyMutation,
    replaceDeck,
    undo,
    redo,
    canUndo,
    canRedo,
    subscribe,
    exportJsonString,
    exportArchiveBuffer,
  };
}
