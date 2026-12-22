/**
 * Companion Editor UI Drawer
 * Lightweight slide/element inspector and Raw JSON editor with live validation,
 * fit-score feedback, undo/redo, and portable .json / .apb export.
 */

import './editor.css';
import {
  addElement,
  addSlide,
  deleteElement,
  deleteSlide,
  duplicateSlide,
  formatDeckJson,
  moveElement,
  parseAndValidateDeckJson,
  reorderSlide,
  updateElement,
  updateSlideMeta,
} from './deck-state.js';

const SLIDE_LAYOUTS = ['single-column', 'two-column', 'title', 'blank'];
const SLIDE_TRANSITIONS = ['slide', 'fade', 'convex', 'concave', 'zoom'];
const ELEMENT_TYPES = [
  'text',
  'bullets',
  'callout',
  'code',
  'image',
  'mermaid',
  'table',
];
const FONT_SIZES = ['small', 'medium', 'large', 'xl', 'xxl'];
const ALIGNMENTS = ['left', 'center', 'right', 'justify'];
const BULLET_STYLES = ['disc', 'circle', 'square', 'number', 'none'];
const CALLOUT_TYPES = ['info', 'tip', 'warning', 'important', 'note'];
const MERMAID_THEMES = ['default', 'dark', 'forest', 'neutral'];

const LAYOUT_ALLOWED_AREAS = {
  title: ['center'],
  'two-column': ['header', 'left', 'right', 'footer'],
  'single-column': ['header', 'content', 'footer'],
  blank: ['header', 'content', 'footer'],
};

const RAW_JSON_DEBOUNCE_MS = 250;
const INSPECTOR_INPUT_DEBOUNCE_MS = 140;

function escapeHtml(text) {
  if (text === null || text === undefined) {
    return '';
  }

  return String(text).replace(
    /[&<>"']/g,
    (ch) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;',
      })[ch],
  );
}

function formatCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str) || /^\s|\s$/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsvRow(cells) {
  return (Array.isArray(cells) ? cells : []).map(formatCsvCell).join(', ');
}

function parseCsvRows(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let wasQuoted = false;

  const pushCell = () => {
    row.push(wasQuoted ? cell : cell.trim());
    cell = '';
    wasQuoted = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.trim() === '' && !wasQuoted) {
      cell = '';
      inQuotes = true;
      wasQuoted = true;
      continue;
    }

    if (ch === ',') {
      pushCell();
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      pushCell();
      if (!(row.length === 1 && row[0] === '')) {
        rows.push(row);
      }
      row = [];
      continue;
    }

    cell += ch;
  }

  pushCell();
  if (!(row.length === 1 && row[0] === '')) {
    rows.push(row);
  }

  return rows;
}

function normalizeHexForColorInput(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

function slugifyFilename(title) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'presentation';
}

function deriveSlideLabel(slide, index) {
  if (slide?.title && slide.title.trim()) {
    return slide.title.trim();
  }

  const elements = Array.isArray(slide?.elements) ? slide.elements : [];
  for (const el of elements) {
    if (el?.type === 'text' && typeof el.content === 'string') {
      const heading = el.content.match(/^\s*#{1,6}\s+(.+)$/m);
      if (heading) {
        const cleaned = heading[1].replace(/[`*_]/g, '').trim();
        if (cleaned) {
          return cleaned;
        }
      }
    }
  }

  for (const el of elements) {
    if (el?.type === 'text' && typeof el.content === 'string') {
      const firstLine = el.content
        .split(/\r?\n/)
        .map((line) => line.replace(/^#{1,6}\s+|[`*_]/g, '').trim())
        .find(Boolean);
      if (firstLine) {
        return firstLine;
      }
    }
  }

  return slide?.id || `Slide ${index + 1}`;
}

function summarizeElement(element) {
  if (!element || typeof element !== 'object') {
    return '';
  }

  switch (element.type) {
    case 'text':
      return String(element.content || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48);
    case 'bullets':
      return `${Array.isArray(element.items) ? element.items.length : 0} item(s)`;
    case 'callout':
      return (element.title || element.content || '').slice(0, 48);
    case 'code':
      return `${element.language || 'code'}${element.caption ? ` · ${element.caption}` : ''}`;
    case 'image':
      return element.alt || element.src || 'image';
    case 'mermaid':
      return String(element.diagram || '')
        .split(/\r?\n/)[0]
        ?.trim()
        .slice(0, 48);
    case 'table':
      return `${Array.isArray(element.headers) ? element.headers.length : 0}×${Array.isArray(element.rows) ? element.rows.length : 0}`;
    default:
      return '';
  }
}

function hasComplexBulletItems(items) {
  return Array.isArray(items) && items.some((item) => typeof item !== 'string');
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/**
 * Create and mount the Companion Editor drawer.
 */
export function createCompanionEditor({
  store,
  reveal,
  onApplyDeck,
  onOpenChange,
  getCurrentSlideIndex,
  getAuditSummary,
}) {
  const existing = document.getElementById('companion-editor-drawer');
  if (existing) {
    existing.remove();
  }
  document.getElementById('editor-btn')?.remove();

  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'editor-btn';
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-label', 'Toggle companion editor');
  toggleBtn.textContent = 'Edit';
  toggleBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggle();
  });
  document.body.appendChild(toggleBtn);

  const drawer = document.createElement('aside');
  drawer.id = 'companion-editor-drawer';
  drawer.className = 'companion-editor-drawer';
  drawer.setAttribute('role', 'region');
  drawer.setAttribute('aria-label', 'Companion Deck Editor');
  drawer.setAttribute('aria-hidden', 'true');

  drawer.innerHTML = `
    <header class="editor-header">
      <div class="editor-header-top">
        <div class="editor-title-group">
          <span class="editor-kicker">Companion Editor</span>
          <h2 class="editor-deck-title" data-editor-deck-title>Presentation</h2>
        </div>
        <button type="button" class="editor-close-btn" data-editor-action="close" aria-label="Close companion editor">&times;</button>
      </div>
      <div class="editor-header-meta">
        <span class="editor-pill editor-pill-valid" data-editor-schema-status>Valid</span>
        <span class="editor-pill editor-pill-neutral" data-editor-fit-pill>Fit --</span>
      </div>
      <div class="editor-header-actions">
        <button type="button" class="editor-btn" data-editor-action="undo" disabled title="Undo">Undo</button>
        <button type="button" class="editor-btn" data-editor-action="redo" disabled title="Redo">Redo</button>
        <button type="button" class="editor-btn" data-editor-action="download-json" title="Download canonical JSON">.json</button>
        <button type="button" class="editor-btn editor-btn-primary" data-editor-action="download-apb" title="Download portable .apb archive">.apb</button>
      </div>
      <div class="editor-status-notice" data-editor-notice role="alert" hidden></div>
    </header>
    <div class="editor-tabs" role="tablist" aria-label="Editor views">
      <button type="button" class="editor-tab is-active" role="tab" id="editor-tab-inspector" aria-controls="editor-panel-inspector" aria-selected="true" data-editor-tab="inspector">Inspector</button>
      <button type="button" class="editor-tab" role="tab" id="editor-tab-raw" aria-controls="editor-panel-raw" aria-selected="false" data-editor-tab="raw">Raw JSON</button>
    </div>
    <div class="editor-body">
      <section class="editor-panel" id="editor-panel-inspector" role="tabpanel" aria-labelledby="editor-tab-inspector" data-editor-panel="inspector"></section>
      <section class="editor-panel editor-panel-raw" id="editor-panel-raw" role="tabpanel" aria-labelledby="editor-tab-raw" data-editor-panel="raw" hidden>
        <div class="editor-raw-toolbar">
          <div class="editor-scope-group" role="group" aria-label="JSON scope">
            <button type="button" class="editor-scope-btn is-active" data-raw-scope="slide">Current Slide</button>
            <button type="button" class="editor-scope-btn" data-raw-scope="deck">Full Deck</button>
          </div>
          <button type="button" class="editor-btn editor-btn-compact" data-editor-action="format-json">Format JSON</button>
        </div>
        <textarea class="editor-raw-textarea" data-editor-raw-textarea spellcheck="false" aria-label="Presentation JSON editor"></textarea>
        <div class="editor-validation-panel" data-editor-validation-panel aria-live="polite"></div>
      </section>
    </div>
  `;

  document.body.appendChild(drawer);

  const deckTitleEl = drawer.querySelector('[data-editor-deck-title]');
  const schemaStatusEl = drawer.querySelector('[data-editor-schema-status]');
  const fitPillEl = drawer.querySelector('[data-editor-fit-pill]');
  const noticeEl = drawer.querySelector('[data-editor-notice]');
  const undoBtn = drawer.querySelector('[data-editor-action="undo"]');
  const redoBtn = drawer.querySelector('[data-editor-action="redo"]');
  const downloadJsonBtn = drawer.querySelector(
    '[data-editor-action="download-json"]',
  );
  const downloadApbBtn = drawer.querySelector(
    '[data-editor-action="download-apb"]',
  );
  const closeBtn = drawer.querySelector('[data-editor-action="close"]');
  const inspectorPanel = drawer.querySelector(
    '[data-editor-panel="inspector"]',
  );
  const rawPanel = drawer.querySelector('[data-editor-panel="raw"]');
  const rawTextarea = drawer.querySelector('[data-editor-raw-textarea]');
  const validationPanel = drawer.querySelector('[data-editor-validation-panel]');
  const tabButtons = Array.from(drawer.querySelectorAll('[data-editor-tab]'));
  const scopeButtons = Array.from(drawer.querySelectorAll('[data-raw-scope]'));
  const formatJsonBtn = drawer.querySelector(
    '[data-editor-action="format-json"]',
  );

  let openState = false;
  let activeTab = 'inspector';
  let rawScope = 'slide';
  let currentSlideIndex = clampSlideIndex(
    getCurrentSlideIndex?.() ?? reveal?.getIndices?.()?.h ?? 0,
  );
  let latestAudit = getAuditSummary?.() || null;
  let rawJsonTimer = null;
  let pendingRawSlideIndex = null;
  let pendingRawScope = null;
  let inspectorInputTimer = null;
  let pendingInspectorFlush = null;
  let pendingInspectorKey = null;
  let suppressInspectorRerender = false;
  let suppressRawJsonSync = false;
  let pendingTargetSlideIndex = null;
  let rawDraftValidation = null;
  let lastAppliedDeckJson = JSON.stringify(store.getState().canonicalDeck);
  let lastSelectedNewSlideLayout = 'single-column';
  let lastSelectedNewElementType = 'text';

  function clampSlideIndex(index, deck = store.getState().canonicalDeck) {
    const slideCount = Math.max(1, deck?.presentation?.slides?.length || 1);
    const num = Number.isInteger(index) ? index : 0;
    return Math.min(Math.max(num, 0), slideCount - 1);
  }

  function showNotice(message, severity = 'error') {
    if (!message) {
      noticeEl.textContent = '';
      noticeEl.classList.remove('is-warning');
      noticeEl.hidden = true;
      return;
    }
    noticeEl.textContent = message;
    noticeEl.classList.toggle('is-warning', severity === 'warning');
    noticeEl.hidden = false;
  }

  function flushPendingInspectorEdit() {
    if (inspectorInputTimer !== null) {
      window.clearTimeout(inspectorInputTimer);
      inspectorInputTimer = null;
    }
    if (pendingInspectorFlush) {
      const fn = pendingInspectorFlush;
      pendingInspectorFlush = null;
      pendingInspectorKey = null;
      fn();
    }
  }

  function flushPendingRawJson() {
    if (rawJsonTimer !== null) {
      window.clearTimeout(rawJsonTimer);
      rawJsonTimer = null;
      const targetSlide = pendingRawSlideIndex ?? currentSlideIndex;
      const targetScope = pendingRawScope ?? rawScope;
      pendingRawSlideIndex = null;
      pendingRawScope = null;
      validateAndApplyRawJson({
        slideIndex: targetSlide,
        scope: targetScope,
      });
    }
  }

  function scheduleInspectorMutation(fieldKey, mutatorFn) {
    if (pendingInspectorFlush && pendingInspectorKey !== fieldKey) {
      flushPendingInspectorEdit();
    } else if (inspectorInputTimer !== null) {
      window.clearTimeout(inspectorInputTimer);
    }

    const execute = () => {
      inspectorInputTimer = null;
      pendingInspectorFlush = null;
      pendingInspectorKey = null;
      suppressInspectorRerender = true;
      try {
        const result = store.applyMutation(mutatorFn);
        if (!result.ok) {
          const firstError = result.validation?.errors?.[0];
          showNotice(
            firstError
              ? `${firstError.path || 'Schema'}: ${firstError.message}`
              : 'Invalid field value.',
          );
          renderHeaderStatus(result.validation);
        } else {
          showNotice('');
        }
      } catch (error) {
        showNotice(error.message);
      } finally {
        suppressInspectorRerender = false;
      }
    };

    pendingInspectorKey = fieldKey;
    pendingInspectorFlush = execute;
    inspectorInputTimer = window.setTimeout(
      execute,
      INSPECTOR_INPUT_DEBOUNCE_MS,
    );
  }

  function commitStructuralMutation(mutatorFn, { targetSlideIndex = null } = {}) {
    flushPendingInspectorEdit();
    pendingTargetSlideIndex = targetSlideIndex;
    try {
      const result = store.applyMutation(mutatorFn);
      if (!result.ok) {
        pendingTargetSlideIndex = null;
        const firstError = result.validation?.errors?.[0];
        showNotice(
          firstError
            ? `${firstError.path || 'Schema'}: ${firstError.message}`
            : 'Edit rejected by presentation schema.',
        );
        renderHeaderStatus(result.validation);
        return false;
      }
      showNotice('');
      if (!result.changed) {
        pendingTargetSlideIndex = null;
      }
      return true;
    } catch (error) {
      pendingTargetSlideIndex = null;
      showNotice(error.message);
      return false;
    }
  }

  function renderHeaderStatus(overrideValidation = null) {
    const state = store.getState();
    const deck = state.canonicalDeck;
    const title = deck?.presentation?.metadata?.title || 'Untitled Presentation';
    deckTitleEl.textContent = title;
    deckTitleEl.title = title;

    undoBtn.disabled = !state.canUndo;
    redoBtn.disabled = !state.canRedo;

    if (rawDraftValidation && activeTab === 'raw') {
      if (rawDraftValidation.parseError) {
        schemaStatusEl.textContent = 'Invalid JSON';
        schemaStatusEl.className = 'editor-pill editor-pill-error';
        return;
      }
      if (rawDraftValidation.validation && !rawDraftValidation.validation.valid) {
        const errCount = rawDraftValidation.validation.errors?.length || 1;
        const warnCount = rawDraftValidation.validation.warnings?.length || 0;
        schemaStatusEl.textContent =
          warnCount > 0
            ? `${errCount} error${errCount === 1 ? '' : 's'} · ${warnCount} warning${warnCount === 1 ? '' : 's'}`
            : `${errCount} error${errCount === 1 ? '' : 's'}`;
        schemaStatusEl.className = 'editor-pill editor-pill-error';
        return;
      }
    }

    const validation = overrideValidation || state.lastValidation;
    const errorCount = validation?.errors?.length || 0;
    const warningCount = validation?.warnings?.length || 0;

    if (validation && !validation.valid) {
      schemaStatusEl.textContent =
        warningCount > 0
          ? `${errorCount} error${errorCount === 1 ? '' : 's'} · ${warningCount} warning${warningCount === 1 ? '' : 's'}`
          : `${errorCount} error${errorCount === 1 ? '' : 's'}`;
      schemaStatusEl.className = 'editor-pill editor-pill-error';
    } else if (warningCount > 0) {
      schemaStatusEl.textContent = `Valid · ${warningCount} warning${warningCount === 1 ? '' : 's'}`;
      schemaStatusEl.className = 'editor-pill editor-pill-warning';
    } else {
      schemaStatusEl.textContent = 'Valid';
      schemaStatusEl.className = 'editor-pill editor-pill-valid';
    }
  }

  function renderAuditPill() {
    const slideAudit = latestAudit?.slides?.[currentSlideIndex] || null;
    if (!slideAudit) {
      fitPillEl.textContent = 'Fit --';
      fitPillEl.className = 'editor-pill editor-pill-neutral';
      fitPillEl.title = 'Fit score updates after slide layout audit.';
      return;
    }

    const score = slideAudit.fitScore;
    const severity = slideAudit.fitSeverity || 'good';
    fitPillEl.textContent = `Fit ${score}/100`;
    if (severity === 'crowded') {
      fitPillEl.className = 'editor-pill editor-pill-error';
    } else if (severity === 'tight') {
      fitPillEl.className = 'editor-pill editor-pill-warning';
    } else {
      fitPillEl.className = 'editor-pill editor-pill-valid';
    }
    fitPillEl.title =
      slideAudit.recommendations?.[0] || `Slide ${currentSlideIndex + 1} fit (${severity})`;
  }

  function renderSlideStripHtml(slides) {
    const itemsHtml = slides
      .map((slide, idx) => {
        const label = deriveSlideLabel(slide, idx);
        const isActive = idx === currentSlideIndex;
        return `
          <li>
            <button
              type="button"
              class="editor-slide-item${isActive ? ' is-active' : ''}"
              data-editor-slide-select="${idx}"
              ${isActive ? 'aria-current="true"' : ''}
            >
              <span class="editor-slide-index">${idx + 1}</span>
              <span class="editor-slide-label">${escapeHtml(label)}</span>
            </button>
          </li>
        `;
      })
      .join('');

    const layoutOptions = SLIDE_LAYOUTS.map(
      (layout) =>
        `<option value="${layout}"${layout === lastSelectedNewSlideLayout ? ' selected' : ''}>${layout}</option>`,
    ).join('');

    return `
      <section class="editor-section" aria-label="Slides">
        <div class="editor-section-header">
          <h3 class="editor-section-title">Slides (${slides.length})</h3>
        </div>
        <ul class="editor-slide-strip" data-editor-slide-strip>${itemsHtml}</ul>
        <div class="editor-slide-actions">
          <button type="button" class="editor-btn editor-btn-compact" data-editor-action="move-slide-up"${currentSlideIndex === 0 ? ' disabled' : ''}>Move Up</button>
          <button type="button" class="editor-btn editor-btn-compact" data-editor-action="move-slide-down"${currentSlideIndex >= slides.length - 1 ? ' disabled' : ''}>Move Down</button>
          <span class="editor-inline-group">
            <select class="editor-select editor-select-compact" data-editor-field="new-slide-layout" aria-label="New slide layout">${layoutOptions}</select>
            <button type="button" class="editor-btn editor-btn-compact editor-btn-primary" data-editor-action="add-slide">+ Slide</button>
          </span>
          <button type="button" class="editor-btn editor-btn-compact" data-editor-action="duplicate-slide">Duplicate</button>
          <button type="button" class="editor-btn editor-btn-compact editor-btn-danger" data-editor-action="delete-slide"${slides.length <= 1 ? ' disabled' : ''}>Delete</button>
        </div>
      </section>
    `;
  }

  function renderSlideSettingsHtml(slide) {
    const layout = slide.layout || 'single-column';
    const background = slide.background || '';
    const colorHex = normalizeHexForColorInput(background) || '#ffffff';
    const transition = slide.transition || '';
    const duration =
      typeof slide.duration === 'number' ? String(slide.duration) : '';

    return `
      <section class="editor-section" aria-label="Slide settings">
        <div class="editor-section-header">
          <h3 class="editor-section-title">Slide ${currentSlideIndex + 1} Settings</h3>
        </div>
        <div class="editor-grid">
          <label class="editor-field editor-field-full">
            <span class="editor-label">Title</span>
            <input type="text" class="editor-input" data-slide-field="title" value="${escapeHtml(slide.title || '')}" placeholder="Optional slide title">
          </label>
          <label class="editor-field">
            <span class="editor-label">Layout</span>
            <select class="editor-select" data-slide-field="layout">
              ${SLIDE_LAYOUTS.map((opt) => `<option value="${opt}"${opt === layout ? ' selected' : ''}>${opt}</option>`).join('')}
            </select>
          </label>
          <label class="editor-field">
            <span class="editor-label">Transition</span>
            <select class="editor-select" data-slide-field="transition">
              <option value=""${transition === '' ? ' selected' : ''}>Default</option>
              ${SLIDE_TRANSITIONS.map((opt) => `<option value="${opt}"${opt === transition ? ' selected' : ''}>${opt}</option>`).join('')}
            </select>
          </label>
          <div class="editor-field">
            <span class="editor-label">Background</span>
            <div class="editor-color-row">
              <input type="text" class="editor-input" data-slide-field="background" value="${escapeHtml(background)}" placeholder="#F8FAFC or ./bg.jpg" aria-label="Slide background">
              <input type="color" class="editor-color-picker" data-slide-field="background-color" value="${escapeHtml(colorHex)}" aria-label="Slide background color picker">
            </div>
          </div>
          <label class="editor-field">
            <span class="editor-label">Duration (s)</span>
            <input type="number" class="editor-input" data-slide-field="duration" min="0.5" step="0.5" value="${escapeHtml(duration)}" placeholder="Auto">
          </label>
          <label class="editor-field editor-field-full">
            <span class="editor-label">Speaker Notes</span>
            <textarea class="editor-textarea" data-slide-field="speakerNotes" rows="2" placeholder="Presenter notes (markdown supported)">${escapeHtml(slide.speakerNotes || '')}</textarea>
          </label>
        </div>
      </section>
    `;
  }

  function renderAreaSelectHtml(element, slideLayout, elementIndex) {
    const allowedAreas =
      LAYOUT_ALLOWED_AREAS[slideLayout] || LAYOUT_ALLOWED_AREAS['single-column'];
    const currentArea = element.position?.area || 'content';
    const hasLegacyArea = !allowedAreas.includes(currentArea);

    return `
      <select class="editor-select editor-select-compact" data-element-index="${elementIndex}" data-element-field="position.area" aria-label="Element area">
        ${hasLegacyArea ? `<option value="${escapeHtml(currentArea)}" selected disabled>${escapeHtml(currentArea)} (legacy)</option>` : ''}
        ${allowedAreas.map((area) => `<option value="${area}"${area === currentArea ? ' selected' : ''}>${area}</option>`).join('')}
      </select>
    `;
  }

  function renderElementFieldsHtml(element, idx) {
    switch (element.type) {
      case 'text': {
        const fontSize = element.style?.fontSize || '';
        const alignment = element.style?.alignment || '';
        const color = element.style?.color || '';
        const colorHex = normalizeHexForColorInput(color) || '#1e293b';
        return `
          <label class="editor-field">
            <span class="editor-label">Content (Markdown)</span>
            <textarea class="editor-textarea" data-element-index="${idx}" data-element-field="content" rows="3">${escapeHtml(element.content || '')}</textarea>
          </label>
          <div class="editor-grid">
            <label class="editor-field">
              <span class="editor-label">Font Size</span>
              <select class="editor-select" data-element-index="${idx}" data-element-field="style.fontSize">
                <option value=""${fontSize === '' ? ' selected' : ''}>Default</option>
                ${FONT_SIZES.map((s) => `<option value="${s}"${s === fontSize ? ' selected' : ''}>${s}</option>`).join('')}
              </select>
            </label>
            <label class="editor-field">
              <span class="editor-label">Alignment</span>
              <select class="editor-select" data-element-index="${idx}" data-element-field="style.alignment">
                <option value=""${alignment === '' ? ' selected' : ''}>Default</option>
                ${ALIGNMENTS.map((a) => `<option value="${a}"${a === alignment ? ' selected' : ''}>${a}</option>`).join('')}
              </select>
            </label>
            <div class="editor-field editor-field-full">
              <span class="editor-label">Color</span>
              <div class="editor-color-row">
                <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="style.color" value="${escapeHtml(color)}" placeholder="#1E293B" aria-label="Text color">
                <input type="color" class="editor-color-picker" data-element-index="${idx}" data-element-field="style.color-picker" value="${escapeHtml(colorHex)}" aria-label="Text color picker">
              </div>
            </div>
          </div>
        `;
      }

      case 'bullets': {
        const bulletStyle = element.bulletStyle || 'disc';
        const complex = hasComplexBulletItems(element.items);
        const itemsValue = complex
          ? JSON.stringify(element.items || [], null, 2)
          : (element.items || []).join('\n');
        return `
          <label class="editor-field">
            <span class="editor-label">Bullet Style</span>
            <select class="editor-select" data-element-index="${idx}" data-element-field="bulletStyle">
              ${BULLET_STYLES.map((s) => `<option value="${s}"${s === bulletStyle ? ' selected' : ''}>${s}</option>`).join('')}
            </select>
          </label>
          <label class="editor-field">
            <span class="editor-label">${complex ? 'Items (JSON — nested/animated bullets)' : 'Items (one per line)'}</span>
            <textarea class="editor-textarea${complex ? ' editor-mono' : ''}" data-element-index="${idx}" data-element-field="${complex ? 'items-json' : 'items'}" rows="4">${escapeHtml(itemsValue)}</textarea>
          </label>
        `;
      }

      case 'callout': {
        const calloutType = element.calloutType || 'info';
        return `
          <div class="editor-grid">
            <label class="editor-field">
              <span class="editor-label">Type</span>
              <select class="editor-select" data-element-index="${idx}" data-element-field="calloutType">
                ${CALLOUT_TYPES.map((t) => `<option value="${t}"${t === calloutType ? ' selected' : ''}>${t}</option>`).join('')}
              </select>
            </label>
            <label class="editor-field">
              <span class="editor-label">Title</span>
              <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="title" value="${escapeHtml(element.title || '')}" placeholder="Optional title">
            </label>
          </div>
          <label class="editor-field">
            <span class="editor-label">Content (Markdown)</span>
            <textarea class="editor-textarea" data-element-index="${idx}" data-element-field="content" rows="3">${escapeHtml(element.content || '')}</textarea>
          </label>
        `;
      }

      case 'code':
        return `
          <div class="editor-grid">
            <label class="editor-field">
              <span class="editor-label">Language</span>
              <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="language" value="${escapeHtml(element.language || '')}" placeholder="javascript">
            </label>
            <label class="editor-field">
              <span class="editor-label">Caption</span>
              <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="caption" value="${escapeHtml(element.caption || '')}" placeholder="Optional caption">
            </label>
          </div>
          <label class="editor-field">
            <span class="editor-label">Code</span>
            <textarea class="editor-textarea editor-mono" data-element-index="${idx}" data-element-field="code" rows="4" spellcheck="false">${escapeHtml(element.code || '')}</textarea>
          </label>
        `;

      case 'image':
        return `
          <label class="editor-field">
            <span class="editor-label">Source Path / URL</span>
            <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="src" value="${escapeHtml(element.src || '')}">
          </label>
          <div class="editor-grid">
            <label class="editor-field">
              <span class="editor-label">Alt Text</span>
              <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="alt" value="${escapeHtml(element.alt || '')}">
            </label>
            <label class="editor-field">
              <span class="editor-label">Width</span>
              <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="width" value="${escapeHtml(element.width || '')}" placeholder="auto, 60%, 800px">
            </label>
          </div>
          <label class="editor-field">
            <span class="editor-label">Caption</span>
            <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="caption" value="${escapeHtml(element.caption || '')}">
          </label>
        `;

      case 'mermaid': {
        const theme = element.theme || 'default';
        return `
          <label class="editor-field">
            <span class="editor-label">Theme</span>
            <select class="editor-select" data-element-index="${idx}" data-element-field="theme">
              ${MERMAID_THEMES.map((t) => `<option value="${t}"${t === theme ? ' selected' : ''}>${t}</option>`).join('')}
            </select>
          </label>
          <label class="editor-field">
            <span class="editor-label">Diagram Definition</span>
            <textarea class="editor-textarea editor-mono" data-element-index="${idx}" data-element-field="diagram" rows="4" spellcheck="false">${escapeHtml(element.diagram || '')}</textarea>
          </label>
        `;
      }

      case 'table': {
        const headersText = formatCsvRow(element.headers || []);
        const rowsText = (element.rows || [])
          .map((row) => formatCsvRow(row))
          .join('\n');
        return `
          <label class="editor-field">
            <span class="editor-label">Caption</span>
            <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="caption" value="${escapeHtml(element.caption || '')}" placeholder="Optional table caption">
          </label>
          <label class="editor-field">
            <span class="editor-label">Headers (CSV — quote cells containing commas)</span>
            <input type="text" class="editor-input" data-element-index="${idx}" data-element-field="headers" value="${escapeHtml(headersText)}">
          </label>
          <label class="editor-field">
            <span class="editor-label">Rows (one CSV row per line)</span>
            <textarea class="editor-textarea editor-mono" data-element-index="${idx}" data-element-field="rows" rows="4">${escapeHtml(rowsText)}</textarea>
          </label>
        `;
      }

      default:
        return `<p class="editor-empty-state">Edit this element in the Raw JSON tab.</p>`;
    }
  }

  function renderElementsSectionHtml(slide) {
    const elements = Array.isArray(slide.elements) ? slide.elements : [];
    const slideLayout = slide.layout || 'single-column';

    const cardsHtml =
      elements.length === 0
        ? '<p class="editor-empty-state">No elements on this slide yet.</p>'
        : elements
            .map(
              (element, idx) => `
          <div class="editor-element-card" data-element-card="${idx}">
            <div class="editor-element-header">
              <button type="button" class="editor-element-toggle" data-element-action="toggle" data-element-index="${idx}" aria-expanded="true">
                <span class="editor-type-badge">${escapeHtml(element.type)}</span>
                <span class="editor-element-preview">${escapeHtml(summarizeElement(element))}</span>
              </button>
              <span class="editor-element-controls">
                ${renderAreaSelectHtml(element, slideLayout, idx)}
                <button type="button" class="editor-btn editor-btn-compact" data-element-action="move-up" data-element-index="${idx}" aria-label="Move element up"${idx === 0 ? ' disabled' : ''}>&uarr;</button>
                <button type="button" class="editor-btn editor-btn-compact" data-element-action="move-down" data-element-index="${idx}" aria-label="Move element down"${idx >= elements.length - 1 ? ' disabled' : ''}>&darr;</button>
                <button type="button" class="editor-btn editor-btn-compact editor-btn-danger" data-element-action="delete" data-element-index="${idx}" aria-label="Delete element">&times;</button>
              </span>
            </div>
            <div class="editor-element-body">
              ${renderElementFieldsHtml(element, idx)}
            </div>
          </div>
        `,
            )
            .join('');

    return `
      <section class="editor-section" aria-label="Slide elements">
        <div class="editor-section-header">
          <h3 class="editor-section-title">Elements (${elements.length})</h3>
        </div>
        <div class="editor-elements-list">${cardsHtml}</div>
        <div class="editor-add-element-bar">
          <select class="editor-select" data-editor-field="new-element-type" aria-label="Element type to add">
            ${ELEMENT_TYPES.map((t) => `<option value="${t}"${t === lastSelectedNewElementType ? ' selected' : ''}>${t}</option>`).join('')}
          </select>
          <button type="button" class="editor-btn editor-btn-primary" data-editor-action="add-element">+ Add Element</button>
        </div>
      </section>
    `;
  }

  function renderInspector() {
    const deck = store.getState().canonicalDeck;
    const slides = deck?.presentation?.slides || [];
    currentSlideIndex = clampSlideIndex(currentSlideIndex, deck);
    const slide = slides[currentSlideIndex];

    if (!slide) {
      inspectorPanel.innerHTML =
        '<p class="editor-empty-state">No slide data available.</p>';
      return;
    }

    inspectorPanel.innerHTML =
      renderSlideStripHtml(slides) +
      renderSlideSettingsHtml(slide) +
      renderElementsSectionHtml(slide);
  }

  function updateSlideStripActiveState() {
    const deck = store.getState().canonicalDeck;
    const slides = deck?.presentation?.slides || [];
    const buttons = inspectorPanel.querySelectorAll('[data-editor-slide-select]');
    buttons.forEach((btn) => {
      const idx = Number.parseInt(btn.dataset.editorSlideSelect, 10);
      const isActive = idx === currentSlideIndex;
      btn.classList.toggle('is-active', isActive);
      if (isActive) {
        btn.setAttribute('aria-current', 'true');
      } else {
        btn.removeAttribute('aria-current');
      }
      const labelEl = btn.querySelector('.editor-slide-label');
      if (labelEl && slides[idx]) {
        labelEl.textContent = deriveSlideLabel(slides[idx], idx);
      }
    });
  }

  function syncRawJsonFromStore() {
    const deck = store.getState().canonicalDeck;
    const slides = deck?.presentation?.slides || [];
    currentSlideIndex = clampSlideIndex(currentSlideIndex, deck);
    const target = rawScope === 'deck' ? deck : slides[currentSlideIndex];
    rawTextarea.value = formatDeckJson(target);
    rawTextarea.classList.remove('has-error');
    rawDraftValidation = null;
    renderValidationPanel(store.getState().lastValidation, null);
  }

  function renderValidationPanel(validation, parseError) {
    if (parseError) {
      rawTextarea.classList.add('has-error');
      validationPanel.innerHTML = `
        <div class="editor-validation-banner editor-validation-banner-error" role="alert">
          <strong>JSON Syntax Error</strong>
          <ul class="editor-validation-list">
            <li class="editor-validation-item">${escapeHtml(parseError)}</li>
          </ul>
        </div>
      `;
      return;
    }

    const errors = validation?.errors || [];
    const warnings = validation?.warnings || [];

    if (errors.length > 0) {
      rawTextarea.classList.add('has-error');
    } else {
      rawTextarea.classList.remove('has-error');
    }

    const blocks = [];

    if (errors.length > 0) {
      blocks.push(`
        <div class="editor-validation-banner editor-validation-banner-error" role="alert">
          <strong>${errors.length} Schema Error${errors.length === 1 ? '' : 's'} (live preview preserved)</strong>
          <ul class="editor-validation-list">
            ${errors
              .map(
                (err) => `
              <li class="editor-validation-item">
                <span class="editor-validation-path">${escapeHtml(err.path || '/')}</span>
                <span>${escapeHtml(err.message)}</span>
                ${err.suggestion ? `<span class="editor-validation-suggestion">${escapeHtml(err.suggestion)}</span>` : ''}
              </li>
            `,
              )
              .join('')}
          </ul>
        </div>
      `);
    }

    if (warnings.length > 0) {
      blocks.push(`
        <div class="editor-validation-banner editor-validation-banner-warning" role="status">
          <strong>${warnings.length} Advisory Warning${warnings.length === 1 ? '' : 's'}</strong>
          <ul class="editor-validation-list">
            ${warnings
              .map(
                (warn) => `
              <li class="editor-validation-item">
                <span class="editor-validation-path">${escapeHtml(warn.path || '/')}</span>
                <span>${escapeHtml(warn.message)}</span>
                ${warn.suggestion ? `<span class="editor-validation-suggestion">${escapeHtml(warn.suggestion)}</span>` : ''}
              </li>
            `,
              )
              .join('')}
          </ul>
        </div>
      `);
    }

    if (blocks.length === 0) {
      blocks.push(`
        <div class="editor-validation-banner editor-validation-banner-ok" role="status">
          Schema valid — changes apply live.
        </div>
      `);
    }

    validationPanel.innerHTML = blocks.join('');
  }

  function validateAndApplyRawJson({
    slideIndex = currentSlideIndex,
    scope = rawScope,
  } = {}) {
    const rawText = rawTextarea.value;
    let parsedResult;

    if (scope === 'deck') {
      parsedResult = parseAndValidateDeckJson(rawText);
    } else {
      let parsedSlide;
      try {
        parsedSlide = JSON.parse(rawText);
      } catch (error) {
        parsedResult = {
          ok: false,
          parseError: error.message,
          validation: null,
        };
      }

      if (!parsedResult) {
        const candidateDeck = store.getState().canonicalDeck;
        const idx = clampSlideIndex(slideIndex, candidateDeck);
        candidateDeck.presentation.slides[idx] = parsedSlide;
        parsedResult = parseAndValidateDeckJson(JSON.stringify(candidateDeck));
      }
    }

    if (!parsedResult.ok) {
      rawDraftValidation = {
        parseError: parsedResult.parseError,
        validation: parsedResult.validation,
      };
      renderValidationPanel(parsedResult.validation, parsedResult.parseError);
      renderHeaderStatus();
      return false;
    }

    rawDraftValidation = null;
    renderValidationPanel(parsedResult.validation, null);

    suppressRawJsonSync = true;
    try {
      const replaceResult = store.replaceDeck(parsedResult.deck);
      if (!replaceResult.ok) {
        rawDraftValidation = {
          parseError: replaceResult.parseError,
          validation: replaceResult.validation,
        };
        renderValidationPanel(
          replaceResult.validation,
          replaceResult.parseError,
        );
        renderHeaderStatus();
        return false;
      }
      showNotice('');
      renderHeaderStatus();
      return true;
    } finally {
      suppressRawJsonSync = false;
    }
  }

  function renderAll() {
    if (!suppressRawJsonSync) {
      syncRawJsonFromStore();
    }
    renderHeaderStatus();
    renderAuditPill();
    renderInspector();
  }

  function setActiveTab(nextTab) {
    flushPendingInspectorEdit();
    flushPendingRawJson();
    activeTab = nextTab === 'raw' ? 'raw' : 'inspector';
    tabButtons.forEach((btn) => {
      const isSelected = btn.dataset.editorTab === activeTab;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
    inspectorPanel.hidden = activeTab !== 'inspector';
    rawPanel.hidden = activeTab !== 'raw';
    if (activeTab === 'raw') {
      syncRawJsonFromStore();
    } else {
      rawDraftValidation = null;
      renderInspector();
    }
    renderHeaderStatus();
  }

  function setRawScope(nextScope) {
    flushPendingRawJson();
    rawScope = nextScope === 'deck' ? 'deck' : 'slide';
    scopeButtons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.rawScope === rawScope);
    });
    syncRawJsonFromStore();
    renderHeaderStatus();
  }

  // Subscribe to store updates
  const unsubscribeStore = store.subscribe((state) => {
    const nextDeckJson = JSON.stringify(state.canonicalDeck);
    const deckChanged = nextDeckJson !== lastAppliedDeckJson;
    if (!deckChanged) {
      pendingTargetSlideIndex = null;
      renderHeaderStatus();
      return;
    }
    lastAppliedDeckJson = nextDeckJson;

    currentSlideIndex = clampSlideIndex(
      pendingTargetSlideIndex ?? currentSlideIndex,
      state.canonicalDeck,
    );
    const targetForHotReload = pendingTargetSlideIndex ?? currentSlideIndex;
    pendingTargetSlideIndex = null;

    renderHeaderStatus();
    if (suppressInspectorRerender) {
      updateSlideStripActiveState();
    } else {
      renderInspector();
    }
    if (!suppressRawJsonSync) {
      syncRawJsonFromStore();
    }

    Promise.resolve(
      onApplyDeck?.(state.canonicalDeck, {
        targetSlideIndex: targetForHotReload,
      }),
    ).catch((error) => {
      showNotice(`Preview update failed: ${error?.message || error}`);
    });
  });

  // Header & tab events
  closeBtn.addEventListener('click', () => close());

  undoBtn.addEventListener('click', () => {
    flushPendingInspectorEdit();
    flushPendingRawJson();
    rawDraftValidation = null;
    store.undo();
  });

  redoBtn.addEventListener('click', () => {
    flushPendingInspectorEdit();
    flushPendingRawJson();
    rawDraftValidation = null;
    store.redo();
  });

  downloadJsonBtn.addEventListener('click', () => {
    flushPendingInspectorEdit();
    flushPendingRawJson();
    if (activeTab === 'raw' && rawDraftValidation) {
      showNotice('Fix Raw JSON errors before downloading .json.');
      return;
    }
    try {
      const jsonText = store.exportJsonString();
      const title = store.getState().canonicalDeck?.presentation?.metadata?.title;
      const filename = `${slugifyFilename(title)}.json`;
      const blob = new Blob([jsonText], {
        type: 'application/json;charset=utf-8',
      });
      triggerBlobDownload(blob, filename);
      store.markSaved();
      showNotice('');
    } catch (error) {
      showNotice(`JSON export failed: ${error.message}`);
    }
  });

  downloadApbBtn.addEventListener('click', async () => {
    flushPendingInspectorEdit();
    flushPendingRawJson();
    if (activeTab === 'raw' && rawDraftValidation) {
      showNotice('Fix Raw JSON errors before downloading .apb.');
      return;
    }
    downloadApbBtn.disabled = true;
    try {
      const result = await store.exportArchiveBuffer();
      const missingAssets = Array.isArray(result?.missingAssets)
        ? result.missingAssets
        : [];
      const bytes = result?.buffer ?? result;
      const title = store.getState().canonicalDeck?.presentation?.metadata?.title;
      const filename = `${slugifyFilename(title)}.apb`;
      const blob = new Blob([bytes], { type: 'application/zip' });
      triggerBlobDownload(blob, filename);
      if (missingAssets.length > 0) {
        const names = missingAssets
          .map((item) =>
            typeof item === 'string'
              ? item
              : item?.assetPath || item?.resolvedPath || 'unknown',
          )
          .slice(0, 5)
          .join(', ');
        const extra =
          missingAssets.length > 5
            ? ` (+${missingAssets.length - 5} more)`
            : '';
        showNotice(
          `Archive downloaded with ${missingAssets.length} missing asset${missingAssets.length === 1 ? '' : 's'}: ${names}${extra}. Deck not marked saved.`,
          'warning',
        );
      } else {
        store.markSaved();
        showNotice('');
      }
    } catch (error) {
      showNotice(`Archive export failed: ${error.message}`);
    } finally {
      downloadApbBtn.disabled = false;
    }
  });

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.editorTab));
  });

  scopeButtons.forEach((btn) => {
    btn.addEventListener('click', () => setRawScope(btn.dataset.rawScope));
  });

  formatJsonBtn.addEventListener('click', () => {
    if (rawJsonTimer !== null) {
      window.clearTimeout(rawJsonTimer);
      rawJsonTimer = null;
      pendingRawSlideIndex = null;
      pendingRawScope = null;
    }
    try {
      const parsed = JSON.parse(rawTextarea.value);
      rawTextarea.value = formatDeckJson(parsed);
      validateAndApplyRawJson();
    } catch (error) {
      rawDraftValidation = { parseError: error.message, validation: null };
      renderValidationPanel(null, error.message);
      renderHeaderStatus();
    }
  });

  rawTextarea.addEventListener('input', () => {
    if (rawJsonTimer !== null) {
      window.clearTimeout(rawJsonTimer);
    }
    pendingRawSlideIndex = currentSlideIndex;
    pendingRawScope = rawScope;
    rawJsonTimer = window.setTimeout(() => {
      rawJsonTimer = null;
      const targetSlide = pendingRawSlideIndex ?? currentSlideIndex;
      const targetScope = pendingRawScope ?? rawScope;
      pendingRawSlideIndex = null;
      pendingRawScope = null;
      validateAndApplyRawJson({
        slideIndex: targetSlide,
        scope: targetScope,
      });
    }, RAW_JSON_DEBOUNCE_MS);
  });

  // Inspector delegated clicks
  inspectorPanel.addEventListener('click', (event) => {
    const slideBtn = event.target.closest?.('[data-editor-slide-select]');
    if (slideBtn) {
      flushPendingInspectorEdit();
      const idx = Number.parseInt(slideBtn.dataset.editorSlideSelect, 10);
      if (Number.isInteger(idx)) {
        currentSlideIndex = clampSlideIndex(idx);
        reveal?.slide?.(currentSlideIndex, 0, -1);
        renderInspector();
        renderAuditPill();
      }
      return;
    }

    const elementActionBtn = event.target.closest?.('[data-element-action]');
    if (elementActionBtn) {
      event.preventDefault();
      event.stopPropagation();
      const action = elementActionBtn.dataset.elementAction;
      const elIdx = Number.parseInt(elementActionBtn.dataset.elementIndex, 10);
      if (!Number.isInteger(elIdx)) {
        return;
      }

      if (action === 'toggle') {
        const card = elementActionBtn.closest('.editor-element-card');
        const body = card?.querySelector('.editor-element-body');
        if (card && body) {
          const nextCollapsed = !body.hidden;
          body.hidden = nextCollapsed;
          card.classList.toggle('is-collapsed', nextCollapsed);
          elementActionBtn.setAttribute(
            'aria-expanded',
            nextCollapsed ? 'false' : 'true',
          );
        }
        return;
      }

      if (action === 'move-up') {
        commitStructuralMutation((d) =>
          moveElement(d, currentSlideIndex, elIdx, elIdx - 1),
        );
      } else if (action === 'move-down') {
        commitStructuralMutation((d) =>
          moveElement(d, currentSlideIndex, elIdx, elIdx + 1),
        );
      } else if (action === 'delete') {
        commitStructuralMutation((d) =>
          deleteElement(d, currentSlideIndex, elIdx),
        );
      }
      return;
    }

    const actionBtn = event.target.closest?.('[data-editor-action]');
    if (!actionBtn) {
      return;
    }

    const action = actionBtn.dataset.editorAction;
    if (action === 'move-slide-up') {
      const target = Math.max(0, currentSlideIndex - 1);
      commitStructuralMutation(
        (d) => reorderSlide(d, currentSlideIndex, target),
        { targetSlideIndex: target },
      );
    } else if (action === 'move-slide-down') {
      const slideCount =
        store.getState().canonicalDeck?.presentation?.slides?.length || 1;
      const target = Math.min(slideCount - 1, currentSlideIndex + 1);
      commitStructuralMutation(
        (d) => reorderSlide(d, currentSlideIndex, target),
        { targetSlideIndex: target },
      );
    } else if (action === 'add-slide') {
      const layoutSelect = inspectorPanel.querySelector(
        '[data-editor-field="new-slide-layout"]',
      );
      const template = layoutSelect?.value || lastSelectedNewSlideLayout;
      lastSelectedNewSlideLayout = template;
      const target = currentSlideIndex + 1;
      commitStructuralMutation(
        (d) => addSlide(d, currentSlideIndex, template),
        { targetSlideIndex: target },
      );
    } else if (action === 'duplicate-slide') {
      const target = currentSlideIndex + 1;
      commitStructuralMutation((d) => duplicateSlide(d, currentSlideIndex), {
        targetSlideIndex: target,
      });
    } else if (action === 'delete-slide') {
      const slidesLen =
        store.getState().canonicalDeck?.presentation?.slides?.length || 1;
      if (slidesLen <= 1) {
        return;
      }
      const target = Math.min(currentSlideIndex, slidesLen - 2);
      commitStructuralMutation((d) => deleteSlide(d, currentSlideIndex), {
        targetSlideIndex: target,
      });
    } else if (action === 'add-element') {
      const typeSelect = inspectorPanel.querySelector(
        '[data-editor-field="new-element-type"]',
      );
      const elType = typeSelect?.value || lastSelectedNewElementType;
      lastSelectedNewElementType = elType;
      commitStructuralMutation((d) =>
        addElement(d, currentSlideIndex, elType),
      );
    }
  });

  // Inspector delegated inputs & selects
  function handleSlideFieldEvent(target, isChange) {
    const field = target.dataset.slideField;
    if (!field) {
      return;
    }

    if (field === 'layout') {
      commitStructuralMutation((d) =>
        updateSlideMeta(d, currentSlideIndex, { layout: target.value }),
      );
      return;
    }

    if (field === 'transition') {
      commitStructuralMutation((d) =>
        updateSlideMeta(d, currentSlideIndex, { transition: target.value }),
      );
      return;
    }

    if (field === 'background-color') {
      const textInput = inspectorPanel.querySelector(
        '[data-slide-field="background"]',
      );
      if (textInput) {
        textInput.value = target.value;
      }
      scheduleInspectorMutation('slide:background', (d) =>
        updateSlideMeta(d, currentSlideIndex, { background: target.value }),
      );
      return;
    }

    if (field === 'background') {
      const hex = normalizeHexForColorInput(target.value);
      const colorPicker = inspectorPanel.querySelector(
        '[data-slide-field="background-color"]',
      );
      if (hex && colorPicker) {
        colorPicker.value = hex;
      }
      scheduleInspectorMutation('slide:background', (d) =>
        updateSlideMeta(d, currentSlideIndex, { background: target.value }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (field === 'duration') {
      const raw = target.value.trim();
      if (raw === '') {
        scheduleInspectorMutation('slide:duration', (d) =>
          updateSlideMeta(d, currentSlideIndex, { duration: '' }),
        );
      } else {
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed)) {
          scheduleInspectorMutation('slide:duration', (d) =>
            updateSlideMeta(d, currentSlideIndex, { duration: parsed }),
          );
        }
      }
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (field === 'title' || field === 'speakerNotes') {
      scheduleInspectorMutation(`slide:${field}`, (d) =>
        updateSlideMeta(d, currentSlideIndex, { [field]: target.value }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
    }
  }

  function handleElementFieldEvent(target, isChange) {
    const field = target.dataset.elementField;
    const elIdx = Number.parseInt(target.dataset.elementIndex, 10);
    if (!field || !Number.isInteger(elIdx)) {
      return;
    }

    if (field === 'position.area') {
      commitStructuralMutation((d) =>
        updateElement(d, currentSlideIndex, elIdx, {
          position: { area: target.value },
        }),
      );
      return;
    }

    if (field === 'style.fontSize') {
      commitStructuralMutation((d) =>
        updateElement(d, currentSlideIndex, elIdx, {
          style: { fontSize: target.value },
        }),
      );
      return;
    }

    if (field === 'style.alignment') {
      commitStructuralMutation((d) =>
        updateElement(d, currentSlideIndex, elIdx, {
          style: { alignment: target.value },
        }),
      );
      return;
    }

    if (field === 'style.color-picker') {
      const textInput = inspectorPanel.querySelector(
        `[data-element-index="${elIdx}"][data-element-field="style.color"]`,
      );
      if (textInput) {
        textInput.value = target.value;
      }
      scheduleInspectorMutation(`el:${elIdx}:style.color`, (d) =>
        updateElement(d, currentSlideIndex, elIdx, {
          style: { color: target.value },
        }),
      );
      return;
    }

    if (field === 'style.color') {
      const hex = normalizeHexForColorInput(target.value);
      const picker = inspectorPanel.querySelector(
        `[data-element-index="${elIdx}"][data-element-field="style.color-picker"]`,
      );
      if (hex && picker) {
        picker.value = hex;
      }
      scheduleInspectorMutation(`el:${elIdx}:style.color`, (d) =>
        updateElement(d, currentSlideIndex, elIdx, {
          style: { color: target.value.trim() },
        }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (
      field === 'bulletStyle' ||
      field === 'calloutType' ||
      field === 'theme'
    ) {
      commitStructuralMutation((d) =>
        updateElement(d, currentSlideIndex, elIdx, { [field]: target.value }),
      );
      return;
    }

    if (field === 'items') {
      const items = target.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      scheduleInspectorMutation(`el:${elIdx}:items`, (d) =>
        updateElement(d, currentSlideIndex, elIdx, { items }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (field === 'items-json') {
      scheduleInspectorMutation(`el:${elIdx}:items-json`, (d) => {
        const parsed = JSON.parse(target.value);
        return updateElement(d, currentSlideIndex, elIdx, { items: parsed });
      });
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (field === 'headers') {
      const parsedHeaderRows = parseCsvRows(target.value);
      const headers = parsedHeaderRows[0] || [];
      scheduleInspectorMutation(`el:${elIdx}:headers`, (d) =>
        updateElement(d, currentSlideIndex, elIdx, { headers }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    if (field === 'rows') {
      const rows = parseCsvRows(target.value);
      scheduleInspectorMutation(`el:${elIdx}:rows`, (d) =>
        updateElement(d, currentSlideIndex, elIdx, { rows }),
      );
      if (isChange) {
        flushPendingInspectorEdit();
      }
      return;
    }

    // Plain string fields: content, title, language, caption, code, src, alt, width, diagram
    scheduleInspectorMutation(`el:${elIdx}:${field}`, (d) =>
      updateElement(d, currentSlideIndex, elIdx, { [field]: target.value }),
    );
    if (isChange) {
      flushPendingInspectorEdit();
    }
  }

  inspectorPanel.addEventListener('input', (event) => {
    const target = event.target;
    if (target.dataset?.slideField) {
      handleSlideFieldEvent(target, false);
    } else if (target.dataset?.elementField) {
      handleElementFieldEvent(target, false);
    }
  });

  inspectorPanel.addEventListener('change', (event) => {
    const target = event.target;
    if (target.dataset?.editorField === 'new-slide-layout') {
      lastSelectedNewSlideLayout = target.value;
      return;
    }
    if (target.dataset?.editorField === 'new-element-type') {
      lastSelectedNewElementType = target.value;
      return;
    }
    if (target.dataset?.slideField) {
      handleSlideFieldEvent(target, true);
    } else if (target.dataset?.elementField) {
      handleElementFieldEvent(target, true);
    }
  });

  // Contain all unmodified non-Escape keys inside the drawer so focused buttons/tabs/inputs never leak to Reveal or app shortcuts
  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      return;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      event.stopPropagation();
    }
  });

  // External event listeners
  function handleAuditUpdated(event) {
    latestAudit = event.detail || getAuditSummary?.() || null;
    renderAuditPill();
  }

  function handleRevealSlideChanged(event) {
    const nextIdx = Number.isInteger(event?.indexh)
      ? event.indexh
      : (getCurrentSlideIndex?.() ?? reveal?.getIndices?.()?.h ?? 0);
    syncCurrentSlide(nextIdx);
  }

  window.addEventListener('presentation-audit-updated', handleAuditUpdated);
  reveal?.on?.('slidechanged', handleRevealSlideChanged);

  function syncCurrentSlide(nextIndex) {
    const deck = store.getState().canonicalDeck;
    const resolved = clampSlideIndex(
      Number.isInteger(nextIndex)
        ? nextIndex
        : (getCurrentSlideIndex?.() ?? reveal?.getIndices?.()?.h ?? 0),
      deck,
    );

    if (resolved === currentSlideIndex) {
      updateSlideStripActiveState();
      renderAuditPill();
      return;
    }

    pendingTargetSlideIndex = resolved;
    flushPendingInspectorEdit();
    pendingTargetSlideIndex = resolved;
    flushPendingRawJson();
    pendingTargetSlideIndex = null;
    currentSlideIndex = resolved;
    rawDraftValidation = null;
    renderAll();
  }

  function refreshAudit(auditSummary = null) {
    latestAudit = auditSummary || getAuditSummary?.() || null;
    renderAuditPill();
  }

  function open() {
    if (openState) {
      return;
    }
    openState = true;
    currentSlideIndex = clampSlideIndex(
      getCurrentSlideIndex?.() ?? reveal?.getIndices?.()?.h ?? 0,
    );
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    toggleBtn.classList.add('active');
    document.body.classList.add('editor-open');
    document.body.dataset.editorOpen = 'true';
    renderAll();
    onOpenChange?.(true);
  }

  function close() {
    if (!openState) {
      return;
    }
    flushPendingInspectorEdit();
    flushPendingRawJson();
    openState = false;
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    toggleBtn.classList.remove('active');
    document.body.classList.remove('editor-open');
    delete document.body.dataset.editorOpen;
    if (drawer.contains(document.activeElement)) {
      document.activeElement.blur?.();
    }
    onOpenChange?.(false);
  }

  function toggle() {
    if (openState) {
      close();
    } else {
      open();
    }
  }

  function isOpen() {
    return openState;
  }

  function getStore() {
    return store;
  }

  function destroy() {
    if (rawJsonTimer !== null) {
      window.clearTimeout(rawJsonTimer);
      rawJsonTimer = null;
    }
    if (inspectorInputTimer !== null) {
      window.clearTimeout(inspectorInputTimer);
      inspectorInputTimer = null;
    }
    pendingInspectorFlush = null;
    unsubscribeStore?.();
    window.removeEventListener('presentation-audit-updated', handleAuditUpdated);
    reveal?.off?.('slidechanged', handleRevealSlideChanged);
    openState = false;
    document.body.classList.remove('editor-open');
    delete document.body.dataset.editorOpen;
    toggleBtn.remove();
    drawer.remove();
  }

  renderAll();

  return {
    open,
    close,
    toggle,
    isOpen,
    destroy,
    refreshAudit,
    syncCurrentSlide,
    getStore,
  };
}
