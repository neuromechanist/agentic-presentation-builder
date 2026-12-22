/**
 * Client-side application
 * Loads presentation JSON, builds it, and initializes Reveal.js
 */

import Reveal from "reveal.js";
import { buildPresentation } from "./index-browser.js";
import { validatePresentation } from "./validator/index.js";
import {
  DEFAULT_ARCHIVE_MAX_BYTES,
  DEFAULT_ARCHIVE_MAX_FILES,
  createImportedDeckFileCatalog,
  parseDeckArchive,
  rewriteImportedPresentationAssetPaths,
} from "./utils/local-deck.js";
import { isLocalAssetReference } from "./utils/deck-archive.js";
import { EXAMPLE_DECK_GALLERY } from "./utils/example-gallery.js";
import { markdownToHtml } from "./utils/markdown-browser.js";
import {
  buildRecommendations,
  calculateFitScore,
  createIssue,
  getFitSeverity,
  toIssueKey,
} from "./utils/fit-guidance.js";
import { createSlideOverview } from "./utils/slide-overview.js";
import { createDeckEditorStore } from "./editor/deck-state.js";
import { createCompanionEditor } from "./editor/editor-ui.js";

// Get presentation path from URL parameter or fall back to the local deck launcher
const params = new URLSearchParams(window.location.search);
let presentationPath = params.get("presentation");
const exportMode = normalizeExportMode(params.get("export"));
const isExportMode = exportMode !== null;
const isVideoExport = exportMode === "video";
const isVideoFragmentsEnabled =
  isVideoExport && params.get("fragments") !== "0";
const PRESENTATION_MODE_STORAGE_KEY = "agentic-presentation-mode";
const WARNINGS_VISIBILITY_STORAGE_KEY = "agentic-presentation-warnings";
const presentationRole = getPresentationRole();
let presentationSourceKind = presentationPath ? "remote" : "launcher";
let mermaidLoaderPromise = null;
let prismLoaderPromise = null;
let mathRendererPromise = null;
let presentationWarningsBySlide = new Map();
let latestPresentationValidation = null;
let latestPresentationAudit = null;
let presentationModeEnabled = getInitialPresentationMode();
let warningsVisible = getInitialWarningsVisibility();
let revealInstance = null;
let slideOverviewInstance = null;
let companionEditorInstance = null;
let hotReloadToken = 0;
let activeScheduleLayoutAudit = null;
let activeAuditControls = null;
let escapeAndOverviewShortcutsBound = false;
let presentationSyncChannel = null;
let presenterSlides = [];
let latestPresenterState = { indexh: 0, indexv: 0, indexf: -1 };
let latestPresenterNextState = { indexh: 0, indexv: 0, indexf: -1 };
let presenterLivePreviewPollId = null;
let localDeckObjectUrls = [];
let localDeckObjectUrlCache = new Map();
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = DEFAULT_ARCHIVE_MAX_BYTES;
const MAX_LOCAL_FILES = DEFAULT_ARCHIVE_MAX_FILES;
const CSS_IMAGE_FUNCTION_PATTERN = /^(?:url|image-set|-webkit-image-set)\s*\(/i;
let launcherPreservedState = { activeTab: "package", pastedText: "" };
let launcherWindowDragGuardsBound = false;
let activeImportToken = 0;
const PRESENT_SERVER_PRESENTATION_ROUTE = "/__agentic__/presentation.json";
const PRESENT_SERVER_CANONICAL_ROUTE =
  "/__agentic__/canonical-presentation.json";
let canonicalPresentationData = null;
let importedAssetContext = null;
let servedAssetUrlByPath = new Map();
let servedAssetBlobCache = new Map();
let latestUnresolvedAssets = [];
window.__presentationValidation = null;
window.__presentationAudit = null;
window.__presentationAgentReport = null;
window.__presentationOverview = null;
window.__presentationEditor = null;
window.__presentationSource = buildPresentationSourceSnapshot();
window.__presentationExport = {
  dimensions: null,
  format: exportMode,
  ready: false,
  totalSlides: 0,
};
window.__presentationMode = {
  enabled: presentationModeEnabled,
  mode: presentationModeEnabled ? "presentation" : "authoring",
  warningsVisible,
};
window.__presentationRole = presentationRole;
window.__getPresentationValidation = () => latestPresentationValidation;
window.__getPresentationAudit = () => latestPresentationAudit;
window.__getPresentationAgentReport = () => window.__presentationAgentReport;

/**
 * Load and render presentation
 */
async function loadAndRenderPresentation(
  presentationData = null,
  options = {},
) {
  try {
    if (options.presentationPath) {
      presentationPath = options.presentationPath;
    }

    if (options.sourceKind) {
      presentationSourceKind = options.sourceKind;
    }

    document.body.classList.toggle(
      "audience-screen",
      presentationRole === "audience",
    );
    document.body.classList.toggle("export-mode", isExportMode);
    document.body.dataset.exportFormat = exportMode || "";
    if (isVideoFragmentsEnabled) {
      document.body.dataset.videoFragments = "true";
    } else {
      delete document.body.dataset.videoFragments;
    }
    const loading = document.getElementById("loading");
    loading.classList.remove("launcher-active");
    loading.style.display = "flex";
    loading.innerHTML = "<div>Loading presentation...</div>";

    let resolvedPresentationData;
    if (presentationData) {
      resolvedPresentationData = presentationData;
      if (Object.prototype.hasOwnProperty.call(options, "canonicalPresentationData")) {
        canonicalPresentationData = options.canonicalPresentationData
          ? structuredClone(options.canonicalPresentationData)
          : null;
      } else if (!canonicalPresentationData) {
        canonicalPresentationData = structuredClone(presentationData);
      }
      if (Object.prototype.hasOwnProperty.call(options, "importedAssetContext")) {
        importedAssetContext = options.importedAssetContext || null;
      }
    } else {
      const rawPresentationData = await loadPresentationFromUrl(presentationPath);
      servedAssetUrlByPath = new Map();
      servedAssetBlobCache = new Map();
      importedAssetContext = null;
      latestUnresolvedAssets = [];

      const canonicalPayload =
        await loadCanonicalPresentationIfServed(presentationPath);
      if (canonicalPayload?.presentationData) {
        canonicalPresentationData = structuredClone(
          canonicalPayload.presentationData,
        );
        servedAssetUrlByPath = new Map(
          Object.entries(canonicalPayload.assetUrlByPath || {}),
        );
      } else {
        canonicalPresentationData = structuredClone(rawPresentationData);
      }

      resolvedPresentationData = rewriteRemotePresentationAssetPaths(
        rawPresentationData,
        presentationPath,
      );
    }

    publishPresentationSource();
    const validationResult = validatePresentation(resolvedPresentationData);
    publishPresentationValidation(validationResult);
    presentationWarningsBySlide = indexWarningsBySlide(
      validationResult.warnings,
    );
    const built = buildPresentation(resolvedPresentationData);
    presenterSlides = buildPresenterSlides(resolvedPresentationData);

    document.title = built.metadata.title || "Presentation";

    if (presentationRole === "presenter") {
      renderPresenterView(built, presenterSlides);
      setupPresenterSync();
      loading.style.display = "none";
      return;
    }

    let styleEl = document.getElementById("apb-theme-style");
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "apb-theme-style";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = built.themeCSS;

    const slidesContainer = getPrimarySlidesContainer();
    slidesContainer.innerHTML = built.slidesHTML;

    await hydrateRenderedImages(slidesContainer);

    loading.style.display = "none";

    const controls = built.metadata.controls || {
      slideNumbers: false,
      progress: true,
      showNotes: false,
    };

    await Reveal.initialize({
      hash: true,
      controls: presentationRole === "audience" || isExportMode ? false : true,
      progress:
        presentationRole === "audience" || isExportMode
          ? false
          : controls.progress,
      center: false,
      transition: isVideoExport ? "none" : "slide",
      backgroundTransition: isVideoExport ? "none" : "fade",
      slideNumber:
        presentationRole === "audience" || isExportMode
          ? false
          : controls.slideNumbers
            ? "c/t"
            : false,
      showNotes: false,
      width: built.dimensions.width,
      height: built.dimensions.height,
      margin: 0.04,
      minScale: isVideoExport ? 0.01 : 0.3,
      maxScale: isVideoExport ? 100 : 1.5,
      overview: false,
      fragments: isVideoExport ? isVideoFragmentsEnabled : !isExportMode,
      pdfSeparateFragments: false,
    });
    // Override URL query parameters (e.g. ?showNotes=true) that Reveal merges after initOptions.
    Reveal.configure({ showNotes: false });
    revealInstance = Reveal;
    window.Reveal = Reveal;

    await initializeMermaidIfNeeded(slidesContainer);
    await renderMathContent(slidesContainer);
    await highlightCodeIfNeeded(slidesContainer);

    if (isExportMode) {
      destroySlideOverview();
      destroyCompanionEditor();
      await prepareExportRendering(Reveal, slidesContainer, built);
    } else {
      createShortcutsHelp();

      const auditControls = createLayoutAuditControls();
      activeAuditControls = auditControls;
      createSettingsControls(auditControls);

      if (presentationRole !== "audience" && presentationRole !== "presenter") {
        mountSlideOverview(Reveal, slidesContainer, built, resolvedPresentationData);
        setupCompanionEditor(Reveal);
      } else {
        destroySlideOverview();
        destroyCompanionEditor();
      }

      bindGlobalEscapeAndOverviewShortcuts();

      applyPresentationMode(presentationModeEnabled, auditControls, {
        persist: false,
      });
      applyWarningsVisibility(warningsVisible, auditControls, {
        persist: false,
      });
      const scheduleLayoutAudit = createLayoutAuditScheduler(
        Reveal,
        auditControls,
        slidesContainer,
      );
      activeScheduleLayoutAudit = scheduleLayoutAudit;

      bindLayoutAuditEvents(Reveal, scheduleLayoutAudit, slidesContainer);
      setupPresentationSync(Reveal);
      scheduleLayoutAudit();

      if (presentationRole !== "audience" && presentationRole !== "presenter") {
        renderUnresolvedAssetsBanner(latestUnresolvedAssets);
      }
    }

    console.log("Presentation loaded successfully:", built.metadata.title);
  } catch (error) {
    console.error("Error loading presentation:", error);
    if (
      presentationSourceKind === "local" ||
      presentationSourceKind === "launcher" ||
      presentationSourceKind === "paste"
    ) {
      renderLocalDeckLauncher(error.message);
      return;
    }

    document.getElementById("loading").innerHTML = `
      <div style="color: #DC2626; text-align: center;">
        <h2>Error Loading Presentation</h2>
        <p>${escapeHtml(error.message)}</p>
        <p><a href="./">Open the local deck picker</a></p>
      </div>
    `;
  }
}

async function loadPresentationFromUrl(path) {
  const response = await fetch(path);
  if (!response.ok) {
    throw new Error(`Failed to load presentation: ${response.statusText}`);
  }

  return response.json();
}

function isServedLocalPresentationPath(deckPath) {
  if (typeof deckPath !== "string" || deckPath.trim().length === 0) {
    return false;
  }

  try {
    const resolvedUrl = new URL(deckPath, window.location.href);
    return resolvedUrl.pathname === PRESENT_SERVER_PRESENTATION_ROUTE;
  } catch {
    return deckPath === PRESENT_SERVER_PRESENTATION_ROUTE;
  }
}

async function loadCanonicalPresentationIfServed(deckPath) {
  if (!isServedLocalPresentationPath(deckPath)) {
    return null;
  }

  try {
    const canonicalUrl = new URL(
      PRESENT_SERVER_CANONICAL_ROUTE,
      new URL(deckPath, window.location.href),
    );
    const response = await fetch(canonicalUrl.href);
    if (!response.ok) {
      return null;
    }

    const payload = await response.json();
    if (!payload || typeof payload !== "object" || !payload.presentationData) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function rewriteServedPresentationAssetPaths(presentationData, assetUrlMap) {
  const clonedPresentation = structuredClone(presentationData);
  const mapAsset = (value) => {
    if (typeof value !== "string" || value.length === 0) {
      return value;
    }
    return assetUrlMap.get(value) ?? value;
  };

  const brandingLogo =
    clonedPresentation.presentation?.metadata?.branding?.logo;
  if (brandingLogo?.src) {
    brandingLogo.src = mapAsset(brandingLogo.src);
  }

  for (const slide of clonedPresentation.presentation?.slides || []) {
    if (slide.background) {
      slide.background = mapAsset(slide.background);
    }

    for (const element of slide.elements || []) {
      if (element.type === "image" && element.src) {
        element.src = mapAsset(element.src);
      }
    }
  }

  return clonedPresentation;
}

function collectCanonicalAssetPaths(deck) {
  const paths = new Set();
  const brandingLogo = deck?.presentation?.metadata?.branding?.logo;
  if (typeof brandingLogo?.src === "string" && brandingLogo.src.length > 0) {
    paths.add(brandingLogo.src);
  }

  for (const slide of deck?.presentation?.slides || []) {
    if (typeof slide?.background === "string" && slide.background.length > 0) {
      paths.add(slide.background);
    }

    for (const element of slide?.elements || []) {
      if (
        element?.type === "image" &&
        typeof element.src === "string" &&
        element.src.length > 0
      ) {
        paths.add(element.src);
      }
    }
  }

  return Array.from(paths);
}

async function resolveServedArchiveFiles(deck) {
  const filesByPath = new Map();
  if (servedAssetUrlByPath.size === 0 || !deck) {
    return filesByPath;
  }

  const rawPaths = collectCanonicalAssetPaths(deck);
  const urlToRawPaths = new Map();

  for (const rawPath of rawPaths) {
    const servedUrl = servedAssetUrlByPath.get(rawPath);
    if (!servedUrl) {
      continue;
    }
    const existing = urlToRawPaths.get(servedUrl);
    if (existing) {
      existing.push(rawPath);
    } else {
      urlToRawPaths.set(servedUrl, [rawPath]);
    }
  }

  await Promise.all(
    Array.from(urlToRawPaths.entries()).map(async ([servedUrl, paths]) => {
      let blob = servedAssetBlobCache.get(servedUrl);
      if (!blob) {
        try {
          const response = await fetch(servedUrl);
          if (!response.ok) {
            return;
          }
          blob = await response.blob();
          servedAssetBlobCache.set(servedUrl, blob);
        } catch {
          return;
        }
      }
      for (const rawPath of paths) {
        filesByPath.set(rawPath, blob);
      }
    }),
  );

  return filesByPath;
}

function rewriteRemotePresentationAssetPaths(presentationData, deckPath) {
  const clonedPresentation = structuredClone(presentationData);
  const deckUrl = new URL(deckPath, window.location.href);
  const appBaseUrl = new URL("./", document.baseURI);
  const isSubpathHosted = appBaseUrl.pathname !== "/";
  const examplesBaseUrl = new URL("./examples/", document.baseURI);

  const brandingLogo =
    clonedPresentation.presentation?.metadata?.branding?.logo;
  if (brandingLogo?.src) {
    brandingLogo.src = resolveRemoteAssetReference(
      brandingLogo.src,
      deckUrl,
      isSubpathHosted,
      examplesBaseUrl,
    );
  }

  for (const slide of clonedPresentation.presentation?.slides || []) {
    if (slide.background) {
      slide.background = resolveRemoteAssetReference(
        slide.background,
        deckUrl,
        isSubpathHosted,
        examplesBaseUrl,
        { isBackground: true },
      );
    }

    for (const element of slide.elements || []) {
      if (element.type === "image" && element.src) {
        element.src = resolveRemoteAssetReference(
          element.src,
          deckUrl,
          isSubpathHosted,
          examplesBaseUrl,
        );
      }
    }
  }

  return clonedPresentation;
}

function resolveRemoteAssetReference(
  assetPath,
  deckUrl,
  isSubpathHosted,
  examplesBaseUrl,
  { isBackground = false } = {},
) {
  if (typeof assetPath !== "string" || assetPath.trim().length === 0) {
    return assetPath;
  }

  const trimmed = assetPath.trim();
  if (trimmed.startsWith("/__agentic__/asset/")) {
    return assetPath;
  }

  if (isBackground && CSS_IMAGE_FUNCTION_PATTERN.test(trimmed)) {
    return assetPath;
  }

  if (!isLocalAssetReference(trimmed, { isBackground })) {
    return assetPath;
  }

  if (trimmed.startsWith("/examples/")) {
    if (!isSubpathHosted) {
      return assetPath;
    }

    return new URL(trimmed.slice("/examples/".length), examplesBaseUrl).href;
  }

  if (trimmed.startsWith("/")) {
    return assetPath;
  }

  try {
    return new URL(trimmed, deckUrl).href;
  } catch {
    return assetPath;
  }
}

function buildPresentationSourceSnapshot() {
  return Object.freeze({
    kind: presentationSourceKind,
    path: presentationPath || null,
    hasLocalAssets: Boolean(importedAssetContext),
  });
}

function publishPresentationSource() {
  window.__presentationSource = buildPresentationSourceSnapshot();
}

function renderExampleGalleryCards() {
  return EXAMPLE_DECK_GALLERY.map(
    (entry) => `
      <a href="?presentation=${escapeHtml(entry.path)}" class="deck-gallery-card" data-example-id="${escapeHtml(entry.id)}">
        <span class="deck-gallery-card-title">${escapeHtml(entry.title)}</span>
        <span class="deck-gallery-card-description">${escapeHtml(entry.description)}</span>
        <span class="deck-gallery-card-tags">
          ${entry.tags.map((tag) => `<span class="deck-gallery-tag">${escapeHtml(tag)}</span>`).join("")}
        </span>
      </a>
    `,
  ).join("");
}

function nextImportToken() {
  activeImportToken += 1;
  return activeImportToken;
}

function isActiveImport(token) {
  return token === activeImportToken;
}

function bindLauncherWindowDragGuards() {
  if (launcherWindowDragGuardsBound) {
    return;
  }

  launcherWindowDragGuardsBound = true;
  const preventLauncherNavigation = (event) => {
    if (presentationSourceKind === "launcher") {
      event.preventDefault();
    }
  };

  window.addEventListener("dragover", preventLauncherNavigation);
  window.addEventListener("drop", preventLauncherNavigation);
}

function renderLocalDeckLauncher(errorMessage = "") {
  activeImportToken += 1;
  revokeLocalDeckObjectUrls();
  presentationSourceKind = "launcher";
  presentationPath = null;
  canonicalPresentationData = null;
  importedAssetContext = null;
  servedAssetUrlByPath = new Map();
  servedAssetBlobCache = new Map();
  latestUnresolvedAssets = [];
  publishPresentationSource();
  renderUnresolvedAssetsBanner([]);
  bindLauncherWindowDragGuards();
  destroySlideOverview();
  destroyCompanionEditor();
  document.title = "Open Local Presentation";
  document.body.classList.remove("audience-screen");
  const slidesContainer = getPrimarySlidesContainer();
  if (slidesContainer) {
    slidesContainer.innerHTML = "";
  }
  const loading = document.getElementById("loading");
  loading.classList.add("launcher-active");
  loading.style.display = "flex";
  const { activeTab, pastedText } = launcherPreservedState;
  const tabActive = (key) => (activeTab === key ? " active" : "");
  const ariaSelected = (key) => (activeTab === key ? "true" : "false");
  const tabIndex = (key) => (activeTab === key ? "0" : "-1");
  const panelHidden = (key) => (activeTab === key ? "" : " hidden");
  const quickGalleryHidden = activeTab === "examples" ? " hidden" : "";
  const galleryCardsHtml = renderExampleGalleryCards();

  loading.innerHTML = `
    <div class="deck-launcher">
      <div class="deck-launcher-card">
        <p class="deck-launcher-kicker">Presentation Viewer</p>
        <h1>Open a presentation</h1>
        <div
          id="deck-drop-zone"
          class="deck-drop-zone"
          role="button"
          aria-label="Drop a presentation package, JSON file, or folder"
          tabindex="0"
        >
          <p class="deck-drop-zone-title">Drop a <code>.apb</code> / <code>.zip</code> package, <code>.json</code> deck, or folder here</p>
          <p class="deck-drop-zone-subtitle">Or click here to browse for a package or JSON file</p>
        </div>
        <div class="deck-launcher-tabs" role="tablist" aria-label="Presentation source">
          <button type="button" class="deck-launcher-tab${tabActive("package")}" data-tab="package" role="tab" id="tab-package" aria-controls="panel-package" aria-selected="${ariaSelected("package")}" tabindex="${tabIndex("package")}">Package / File</button>
          <button type="button" class="deck-launcher-tab${tabActive("folder")}" data-tab="folder" role="tab" id="tab-folder" aria-controls="panel-folder" aria-selected="${ariaSelected("folder")}" tabindex="${tabIndex("folder")}">Folder</button>
          <button type="button" class="deck-launcher-tab${tabActive("paste")}" data-tab="paste" role="tab" id="tab-paste" aria-controls="panel-paste" aria-selected="${ariaSelected("paste")}" tabindex="${tabIndex("paste")}">Paste JSON</button>
          <button type="button" class="deck-launcher-tab${tabActive("examples")}" data-tab="examples" role="tab" id="tab-examples" aria-controls="panel-examples" aria-selected="${ariaSelected("examples")}" tabindex="${tabIndex("examples")}">Examples</button>
        </div>
        ${errorMessage ? `<p class="deck-launcher-error" role="alert">${escapeHtml(errorMessage)}</p>` : ""}
        <div class="deck-launcher-panel${tabActive("package")}" data-panel="package" role="tabpanel" id="panel-package" aria-labelledby="tab-package" tabindex="0"${panelHidden("package")}>
          <p class="deck-launcher-copy">
            Open a bundled <code>.apb</code> or <code>.zip</code> deck package (with all local assets embedded), or a single <code>.json</code> presentation file.
          </p>
          <div class="deck-launcher-actions">
            <button type="button" id="upload-package-btn">Open Package or JSON</button>
          </div>
          <p class="deck-launcher-hint">
            Bundle a deck and its images locally with <code>apb pack deck.json</code>. Packages up to ${Math.round(MAX_ARCHIVE_BYTES / (1024 * 1024))} MB decompressed are supported.
          </p>
          <input id="deck-package-input" type="file" accept=".apb,.zip,.json,application/zip,application/json" hidden>
        </div>
        <div class="deck-launcher-panel${tabActive("folder")}" data-panel="folder" role="tabpanel" id="panel-folder" aria-labelledby="tab-folder" tabindex="0"${panelHidden("folder")}>
          <p class="deck-launcher-copy">
            Choose the folder that contains your JSON deck and any relative assets. The browser will import the deck,
            rewrite local image and background paths, and render it.
          </p>
          <div class="deck-launcher-actions">
            <button type="button" id="open-local-deck-btn">Choose Deck Folder</button>
          </div>
          <p class="deck-launcher-hint">
            Relative <code>image.src</code> and <code>slide.background</code> paths are resolved against the selected JSON file inside that folder.
          </p>
          <input id="local-deck-folder-input" type="file" webkitdirectory directory multiple hidden>
        </div>
        <div class="deck-launcher-panel${tabActive("paste")}" data-panel="paste" role="tabpanel" id="panel-paste" aria-labelledby="tab-paste" tabindex="0"${panelHidden("paste")}>
          <p class="deck-launcher-copy">
            Paste your presentation JSON below. Images with relative paths will not load; use absolute URLs for hosted viewing.
          </p>
          <textarea id="json-paste-input" class="deck-launcher-textarea" placeholder='{"presentation":{"metadata":{"title":"My Deck"},"slides":[...]}}'>${escapeHtml(pastedText)}</textarea>
          <div class="deck-launcher-actions">
            <button type="button" id="render-pasted-json-btn">Present</button>
          </div>
        </div>
        <div class="deck-launcher-panel${tabActive("examples")}" data-panel="examples" role="tabpanel" id="panel-examples" aria-labelledby="tab-examples" tabindex="0"${panelHidden("examples")}>
          <p class="deck-launcher-copy">
            Launch any curated example deck bundled with this viewer.
          </p>
          <div class="deck-gallery-grid">
            ${galleryCardsHtml}
          </div>
        </div>
        <div id="local-deck-selection"></div>
        <section id="deck-gallery-quick" class="deck-gallery-quick" aria-labelledby="deck-gallery-quick-title"${quickGalleryHidden}>
          <div class="deck-gallery-quick-header">
            <h2 id="deck-gallery-quick-title">Example Decks</h2>
          </div>
          <div class="deck-gallery-grid deck-gallery-grid-compact">
            ${galleryCardsHtml}
          </div>
        </section>
      </div>
    </div>
  `;

  const quickGallery = document.getElementById("deck-gallery-quick");
  const tabs = Array.from(document.querySelectorAll(".deck-launcher-tab"));
  const panels = Array.from(document.querySelectorAll(".deck-launcher-panel"));
  const activateTab = (tab) => {
    tabs.forEach((t) => {
      t.classList.remove("active");
      t.setAttribute("aria-selected", "false");
      t.setAttribute("tabindex", "-1");
    });
    panels.forEach((p) => {
      p.classList.remove("active");
      p.setAttribute("hidden", "");
    });
    tab.classList.add("active");
    tab.setAttribute("aria-selected", "true");
    tab.setAttribute("tabindex", "0");
    tab.focus();
    const panel = document.querySelector(
      `.deck-launcher-panel[data-panel="${tab.dataset.tab}"]`,
    );
    panel?.classList.add("active");
    panel?.removeAttribute("hidden");
    launcherPreservedState.activeTab = tab.dataset.tab;
    if (quickGallery) {
      if (tab.dataset.tab === "examples") {
        quickGallery.setAttribute("hidden", "");
      } else {
        quickGallery.removeAttribute("hidden");
      }
    }
  };
  tabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        activateTab(tabs[(idx + 1) % tabs.length]);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        activateTab(tabs[(idx - 1 + tabs.length) % tabs.length]);
      } else if (e.key === "Home") {
        e.preventDefault();
        activateTab(tabs[0]);
      } else if (e.key === "End") {
        e.preventDefault();
        activateTab(tabs[tabs.length - 1]);
      }
    });
  });

  const dropZone = document.getElementById("deck-drop-zone");
  const packageInput = document.getElementById("deck-package-input");
  let dragDepth = 0;

  dropZone?.addEventListener("click", () => {
    packageInput?.click();
  });

  dropZone?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      packageInput?.click();
    }
  });

  dropZone?.addEventListener("dragenter", (event) => {
    event.preventDefault();
    dragDepth += 1;
    dropZone.classList.add("is-dragover");
  });

  dropZone?.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    dropZone.classList.add("is-dragover");
  });

  dropZone?.addEventListener("dragleave", (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropZone.classList.remove("is-dragover");
    }
  });

  dropZone?.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove("is-dragover");

    // Capture DataTransfer entries synchronously before any await.
    const items = Array.from(event.dataTransfer?.items || []);
    const entries = items
      .map((item) =>
        typeof item.webkitGetAsEntry === "function"
          ? item.webkitGetAsEntry()
          : null,
      )
      .filter(Boolean);
    const fallbackFiles = Array.from(event.dataTransfer?.files || []);

    void handleDroppedDataTransfer(entries, fallbackFiles);
  });

  const pasteTextarea = document.getElementById("json-paste-input");
  pasteTextarea?.addEventListener("input", () => {
    launcherPreservedState.pastedText = pasteTextarea.value;
  });

  document
    .getElementById("open-local-deck-btn")
    ?.addEventListener("click", async () => {
      const importToken = nextImportToken();
      try {
        if (typeof window.showDirectoryPicker === "function") {
          const directoryHandle = await window.showDirectoryPicker();
          if (!isActiveImport(importToken)) {
            return;
          }
          const files = await collectLocalDeckFiles(
            directoryHandle,
            directoryHandle.name,
          );
          if (!isActiveImport(importToken)) {
            return;
          }
          await handleLocalDeckFiles(files, importToken);
          return;
        }
      } catch (error) {
        if (isActiveImport(importToken) && error?.name !== "AbortError") {
          renderLocalDeckLauncher(error.message);
        }
        return;
      }

      document.getElementById("local-deck-folder-input")?.click();
    });

  document
    .getElementById("local-deck-folder-input")
    ?.addEventListener("change", async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = "";
      if (files.length === 0) {
        return;
      }

      await handleLocalDeckFiles(files, nextImportToken());
    });

  document
    .getElementById("upload-package-btn")
    ?.addEventListener("click", () => {
      packageInput?.click();
    });

  packageInput?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }

    await handleSingleUploadedFile(file, nextImportToken());
  });

  document
    .getElementById("render-pasted-json-btn")
    ?.addEventListener("click", async () => {
      const text = launcherPreservedState.pastedText.trim();
      if (!text) {
        renderLocalDeckLauncher("Paste your presentation JSON first.");
        return;
      }
      await presentFromJsonText(text, "paste:inline", "Invalid JSON");
    });
}

function isArchiveFile(file) {
  if (!file) {
    return false;
  }

  if (/\.(apb|zip)$/i.test(file.name || "")) {
    return true;
  }

  return (
    file.type === "application/zip" ||
    file.type === "application/x-zip-compressed"
  );
}

function isJsonFile(file) {
  if (!file) {
    return false;
  }

  if (/\.json$/i.test(file.name || "")) {
    return true;
  }

  return Boolean(file.type && /json/i.test(file.type));
}

async function handleSingleUploadedFile(file, importToken = nextImportToken()) {
  if (isArchiveFile(file)) {
    await handleArchiveFile(file, importToken);
    return;
  }

  if (isJsonFile(file)) {
    await handleJsonFile(file, importToken);
    return;
  }

  if (isActiveImport(importToken)) {
    renderLocalDeckLauncher(
      `Expected a .apb, .zip, or .json file; got "${file.name}".`,
    );
  }
}

async function handleArchiveFile(file, importToken) {
  if (file.size > MAX_ARCHIVE_BYTES) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(
        `Archive too large: ${(file.size / 1024 / 1024).toFixed(1)} MB (limit is ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB).`,
      );
    }
    return;
  }

  let parsed;
  try {
    parsed = await parseDeckArchive(file, { maxBytes: MAX_ARCHIVE_BYTES });
  } catch (error) {
    console.error("Archive parse failed:", error);
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(
        `Could not open archive ${file.name}: ${error.message}`,
      );
    }
    return;
  }

  if (!isActiveImport(importToken)) {
    return;
  }

  if (parsed.manifest?.entry && parsed.entryJsonPath) {
    await loadImportedPresentation(
      parsed.filesByPath,
      parsed.entryJsonPath,
      importToken,
    );
    return;
  }

  if (parsed.jsonFiles.length === 0) {
    renderLocalDeckLauncher(
      `No JSON presentation files were found in ${file.name}.`,
    );
    return;
  }

  if (parsed.jsonFiles.includes("presentation.json")) {
    await loadImportedPresentation(
      parsed.filesByPath,
      "presentation.json",
      importToken,
    );
    return;
  }

  if (parsed.jsonFiles.length === 1) {
    await loadImportedPresentation(
      parsed.filesByPath,
      parsed.jsonFiles[0],
      importToken,
    );
    return;
  }

  renderLocalDeckSelection(
    parsed.filesByPath,
    parsed.jsonFiles,
    `Choose a JSON deck from ${file.name}`,
  );
}

async function handleJsonFile(file, importToken) {
  if (file.size > MAX_UPLOAD_BYTES) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(
        `File too large: ${(file.size / 1024 / 1024).toFixed(1)} MB (limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).`,
      );
    }
    return;
  }

  let text;
  try {
    text = await file.text();
  } catch (error) {
    console.error("File read failed:", error);
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(`Could not read ${file.name}: ${error.message}`);
    }
    return;
  }

  if (!isActiveImport(importToken)) {
    return;
  }

  await presentFromJsonText(
    text,
    `upload:${file.name}`,
    `Invalid JSON in ${file.name}`,
  );
}

async function handleDroppedDataTransfer(entries, fallbackFiles) {
  const importToken = nextImportToken();
  try {
    if (entries.length > 0) {
      const hasDirectory = entries.some((entry) => entry.isDirectory);
      if (!hasDirectory && entries.length === 1 && entries[0].isFile) {
        const file = await readEntryFile(entries[0]);
        if (!isActiveImport(importToken)) {
          return;
        }
        await handleSingleUploadedFile(file, importToken);
        return;
      }

      const limits = { count: 0, bytes: 0 };
      const collectedFiles = [];
      for (const entry of entries) {
        collectedFiles.push(
          ...(await collectDroppedEntryFiles(entry, "", limits)),
        );
        if (!isActiveImport(importToken)) {
          return;
        }
      }

      if (collectedFiles.length === 0) {
        renderLocalDeckLauncher("No files were found in the dropped item.");
        return;
      }

      await handleLocalDeckFiles(collectedFiles, importToken);
      return;
    }

    if (fallbackFiles.length === 0) {
      return;
    }

    if (fallbackFiles.length === 1) {
      await handleSingleUploadedFile(fallbackFiles[0], importToken);
      return;
    }

    await handleLocalDeckFiles(fallbackFiles, importToken);
  } catch (error) {
    console.error("Drop import failed:", error);
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(`Could not import dropped item: ${error.message}`);
    }
  }
}

function readEntryFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

function readDirectoryEntriesBatch(directoryReader) {
  return new Promise((resolve, reject) => {
    directoryReader.readEntries(resolve, reject);
  });
}

function recordLocalFileUsage(limits, file) {
  limits.count += 1;
  if (limits.count > MAX_LOCAL_FILES) {
    throw new Error(
      `Folder exceeds maximum file count (${MAX_LOCAL_FILES}).`,
    );
  }

  limits.bytes += file?.size || 0;
  if (limits.bytes > MAX_ARCHIVE_BYTES) {
    throw new Error(
      `Folder exceeds maximum size (${MAX_ARCHIVE_BYTES / (1024 * 1024)} MB).`,
    );
  }
}

function validateLocalDeckFileLimits(files) {
  const limits = { count: 0, bytes: 0 };
  for (const fileEntry of files) {
    const file = fileEntry.file || fileEntry;
    recordLocalFileUsage(limits, file);
  }
}

async function collectDroppedEntryFiles(
  entry,
  pathPrefix = "",
  limits = { count: 0, bytes: 0 },
) {
  const relativePath = pathPrefix ? `${pathPrefix}/${entry.name}` : entry.name;

  if (entry.isFile) {
    const file = await readEntryFile(entry);
    recordLocalFileUsage(limits, file);
    return [{ file, relativePath }];
  }

  if (entry.isDirectory) {
    const reader = entry.createReader();
    const childEntries = [];

    while (true) {
      const batch = await readDirectoryEntriesBatch(reader);
      if (!batch || batch.length === 0) {
        break;
      }
      childEntries.push(...batch);
    }

    const files = [];
    for (const child of childEntries) {
      files.push(
        ...(await collectDroppedEntryFiles(child, relativePath, limits)),
      );
    }
    return files;
  }

  return [];
}

async function presentFromJsonText(text, sourcePath, parseErrorPrefix) {
  activeImportToken += 1;
  revokeLocalDeckObjectUrls();
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    console.error("JSON parse failed:", error);
    renderLocalDeckLauncher(`${parseErrorPrefix}: ${error.message}`);
    return;
  }
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !data.presentation
  ) {
    renderLocalDeckLauncher(
      'JSON must be an object with a "presentation" field (with metadata and slides).',
    );
    return;
  }
  canonicalPresentationData = structuredClone(data);
  importedAssetContext = null;
  servedAssetUrlByPath = new Map();
  servedAssetBlobCache = new Map();
  latestUnresolvedAssets = [];
  presentationPath = sourcePath;
  presentationSourceKind = "paste";
  await loadAndRenderPresentation(data, {
    presentationPath: sourcePath,
    sourceKind: "paste",
    canonicalPresentationData,
    importedAssetContext: null,
  });
}

async function handleLocalDeckFiles(files, importToken = nextImportToken()) {
  try {
    validateLocalDeckFileLimits(files);
  } catch (error) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(error.message);
    }
    return;
  }

  const { filesByPath, jsonFiles } = createImportedDeckFileCatalog(files);

  if (jsonFiles.length === 0) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher("No JSON files were found in the selected folder.");
    }
    return;
  }

  if (jsonFiles.length === 1) {
    await loadImportedPresentation(filesByPath, jsonFiles[0], importToken);
    return;
  }

  if (isActiveImport(importToken)) {
    renderLocalDeckSelection(
      filesByPath,
      jsonFiles,
      "Choose a JSON deck from the selected folder",
    );
  }
}

function renderLocalDeckSelection(filesByPath, jsonFiles, labelText) {
  const selection = document.getElementById("local-deck-selection");
  if (!selection) {
    return;
  }

  selection.innerHTML = `
    <div class="deck-launcher-select">
      <label for="local-deck-json-select">${escapeHtml(labelText)}</label>
      <select id="local-deck-json-select">
        ${jsonFiles.map((path) => `<option value="${escapeHtml(path)}">${escapeHtml(path)}</option>`).join("")}
      </select>
      <button type="button" id="load-selected-local-deck">Load Deck</button>
    </div>
  `;

  selection
    .querySelector("#load-selected-local-deck")
    ?.addEventListener("click", async () => {
      const selectedPath = selection.querySelector(
        "#local-deck-json-select",
      )?.value;
      if (!selectedPath) {
        return;
      }

      await loadImportedPresentation(
        filesByPath,
        selectedPath,
        nextImportToken(),
      );
    });
}

async function loadImportedPresentation(
  filesByPath,
  jsonRelativePath,
  importToken = nextImportToken(),
) {
  const jsonFile = filesByPath.get(jsonRelativePath);
  if (!jsonFile) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(
        `Could not find ${jsonRelativePath} in the selected folder.`,
      );
    }
    return;
  }

  if (jsonFile.size > MAX_UPLOAD_BYTES) {
    if (isActiveImport(importToken)) {
      renderLocalDeckLauncher(
        `File too large: ${(jsonFile.size / 1024 / 1024).toFixed(1)} MB (limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).`,
      );
    }
    return;
  }

  try {
    const fileContent = await jsonFile.text();
    if (!isActiveImport(importToken)) {
      return;
    }

    revokeLocalDeckObjectUrls();
    const presentationData = JSON.parse(fileContent);
    const canonicalCopy = structuredClone(presentationData);
    const rewrittenPresentation = rewriteImportedPresentationAssetPaths(
      presentationData,
      {
        createObjectUrl: getOrCreateCachedObjectUrl,
        filesByPath,
        jsonRelativePath,
      },
    );

    canonicalPresentationData = canonicalCopy;
    importedAssetContext = { filesByPath, jsonRelativePath };
    servedAssetUrlByPath = new Map();
    servedAssetBlobCache = new Map();
    latestUnresolvedAssets = rewrittenPresentation.unresolvedAssets;
    presentationPath = `local:${jsonRelativePath}`;
    presentationSourceKind = "local";

    if (rewrittenPresentation.unresolvedAssets.length > 0) {
      console.warn(
        "Some imported local assets could not be resolved:",
        rewrittenPresentation.unresolvedAssets,
      );
    }

    await loadAndRenderPresentation(rewrittenPresentation.presentationData, {
      presentationPath,
      sourceKind: "local",
      canonicalPresentationData: canonicalCopy,
      importedAssetContext,
    });
  } catch (error) {
    if (!isActiveImport(importToken)) {
      return;
    }
    canonicalPresentationData = null;
    importedAssetContext = null;
    servedAssetUrlByPath = new Map();
    servedAssetBlobCache = new Map();
    latestUnresolvedAssets = [];
    revokeLocalDeckObjectUrls();
    renderLocalDeckLauncher(error.message);
  }
}

function renderUnresolvedAssetsBanner(unresolvedAssets) {
  const existing = document.getElementById("unresolved-assets-banner");
  existing?.remove();

  if (!Array.isArray(unresolvedAssets) || unresolvedAssets.length === 0) {
    return;
  }

  const previewLimit = 3;
  const missingPaths = unresolvedAssets.map((item) => item.assetPath);
  const shown = missingPaths.slice(0, previewLimit).join(", ");
  const remaining = missingPaths.length - previewLimit;
  const suffix = remaining > 0 ? ` and ${remaining} more` : "";
  const label =
    missingPaths.length === 1 ? "Missing local asset" : "Missing local assets";

  const banner = document.createElement("div");
  banner.id = "unresolved-assets-banner";
  banner.className = "unresolved-assets-banner";
  banner.setAttribute("role", "status");
  banner.innerHTML = `
    <span><strong>${label}:</strong> ${escapeHtml(shown)}${escapeHtml(suffix)}</span>
    <button type="button" class="unresolved-assets-dismiss" aria-label="Dismiss missing assets warning">Dismiss</button>
  `;
  banner
    .querySelector(".unresolved-assets-dismiss")
    ?.addEventListener("click", () => {
      banner.remove();
    });
  document.body.appendChild(banner);
}

async function collectLocalDeckFiles(
  directoryHandle,
  pathPrefix = "",
  limits = { count: 0, bytes: 0 },
) {
  const files = [];

  for await (const [entryName, entryHandle] of directoryHandle.entries()) {
    const relativePath = pathPrefix ? `${pathPrefix}/${entryName}` : entryName;

    if (entryHandle.kind === "file") {
      const file = await entryHandle.getFile();
      recordLocalFileUsage(limits, file);
      files.push({ file, relativePath });
      continue;
    }

    if (entryHandle.kind === "directory") {
      files.push(
        ...(await collectLocalDeckFiles(entryHandle, relativePath, limits)),
      );
    }
  }

  return files;
}

function getOrCreateCachedObjectUrl(file) {
  const cached = localDeckObjectUrlCache.get(file);
  if (cached) return cached;
  const url = URL.createObjectURL(file);
  localDeckObjectUrlCache.set(file, url);
  localDeckObjectUrls.push(url);
  return url;
}

function revokeLocalDeckObjectUrls() {
  localDeckObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  localDeckObjectUrls = [];
  localDeckObjectUrlCache.clear();
}

function destroySlideOverview() {
  slideOverviewInstance?.destroy?.();
  slideOverviewInstance = null;
  window.__presentationOverview = null;
}

function mountSlideOverview(reveal, slidesContainer, built, presentationData) {
  destroySlideOverview();
  slideOverviewInstance = createSlideOverview({
    reveal,
    slidesContainer,
    dimensions: built.dimensions,
    slidesData: presentationData?.presentation?.slides || [],
  });
  window.__presentationOverview = {
    open: () => slideOverviewInstance.open(),
    close: () => slideOverviewInstance.close(),
    toggle: () => slideOverviewInstance.toggle(),
    isOpen: () => slideOverviewInstance.isOpen(),
  };
}

function destroyCompanionEditor() {
  hotReloadToken += 1;
  companionEditorInstance?.destroy?.();
  companionEditorInstance = null;
  window.__presentationEditor = null;
}

function setupCompanionEditor(reveal) {
  destroyCompanionEditor();
  if (!canonicalPresentationData) return;

  try {
    const baseStore = createDeckEditorStore(canonicalPresentationData, {
      assetContext: importedAssetContext,
    });
    const store =
      !importedAssetContext && servedAssetUrlByPath.size > 0
        ? {
            ...baseStore,
            async exportArchiveBuffer(options = {}) {
              if (options.filesByPath) {
                return baseStore.exportArchiveBuffer(options);
              }
              const filesByPath = await resolveServedArchiveFiles(
                baseStore.getState().canonicalDeck,
              );
              return baseStore.exportArchiveBuffer({
                ...options,
                filesByPath,
              });
            },
          }
        : baseStore;
    companionEditorInstance = createCompanionEditor({
      store,
      reveal,
      onApplyDeck: (nextDeck, options) =>
        hotReloadPresentation(nextDeck, options),
      onOpenChange: (open) => {
        if (open && presentationModeEnabled) {
          applyPresentationMode(false, activeAuditControls, { persist: false });
        }
        revealInstance?.layout?.();
        activeScheduleLayoutAudit?.();
      },
      getCurrentSlideIndex: () => revealInstance?.getIndices?.()?.h ?? 0,
      getAuditSummary: () => latestPresentationAudit,
    });
    window.__presentationEditor = {
      open: () => companionEditorInstance.open(),
      close: () => companionEditorInstance.close(),
      toggle: () => companionEditorInstance.toggle(),
      isOpen: () => companionEditorInstance.isOpen(),
      getStore: () => companionEditorInstance.getStore(),
    };
  } catch (error) {
    console.warn("Companion editor initialization skipped:", error);
    destroyCompanionEditor();
  }
}

async function hotReloadPresentation(nextCanonicalDeck, { targetSlideIndex = null } = {}) {
  const token = ++hotReloadToken;
  canonicalPresentationData = structuredClone(nextCanonicalDeck);

  let resolved;
  if (importedAssetContext) {
    const rewritten = rewriteImportedPresentationAssetPaths(nextCanonicalDeck, {
      createObjectUrl: getOrCreateCachedObjectUrl,
      filesByPath: importedAssetContext.filesByPath,
      jsonRelativePath: importedAssetContext.jsonRelativePath,
    });
    resolved = rewritten.presentationData;
    latestUnresolvedAssets = rewritten.unresolvedAssets;
    renderUnresolvedAssetsBanner(latestUnresolvedAssets);
  } else if (servedAssetUrlByPath.size > 0) {
    const servedRewritten = rewriteServedPresentationAssetPaths(
      nextCanonicalDeck,
      servedAssetUrlByPath,
    );
    resolved =
      presentationSourceKind === "remote" && presentationPath
        ? rewriteRemotePresentationAssetPaths(servedRewritten, presentationPath)
        : servedRewritten;
  } else if (presentationSourceKind === "remote" && presentationPath) {
    resolved = rewriteRemotePresentationAssetPaths(nextCanonicalDeck, presentationPath);
  } else {
    resolved = structuredClone(nextCanonicalDeck);
  }

  const validation = validatePresentation(canonicalPresentationData);
  publishPresentationValidation(validation);
  presentationWarningsBySlide = indexWarningsBySlide(validation.warnings);

  const built = buildPresentation(resolved);
  presenterSlides = buildPresenterSlides(resolved);
  document.title = built.metadata.title || "Presentation";

  const styleEl =
    document.getElementById("apb-theme-style") ||
    Object.assign(document.head.appendChild(document.createElement("style")), {
      id: "apb-theme-style",
    });
  styleEl.textContent = built.themeCSS;

  const slidesContainer = getPrimarySlidesContainer();
  if (!slidesContainer || !revealInstance) return;
  slidesContainer.innerHTML = built.slidesHTML;

  const builtSlideCount = Math.max(1, resolved?.presentation?.slides?.length || 0);
  const clampedH = Math.min(
    Math.max(targetSlideIndex ?? revealInstance.getIndices?.()?.h ?? 0, 0),
    builtSlideCount - 1,
  );
  const controls = built.metadata.controls || { slideNumbers: false, progress: true, showNotes: false };

  revealInstance.configure({
    width: built.dimensions.width,
    height: built.dimensions.height,
    progress: controls.progress,
    slideNumber: controls.slideNumbers ? "c/t" : false,
    showNotes: false,
  });
  revealInstance.sync();
  revealInstance.slide(clampedH, 0, -1);
  revealInstance.layout();
  mountSlideOverview(revealInstance, slidesContainer, built, resolved);

  const hydrationStages = [
    ["image hydration", () => hydrateRenderedImages(slidesContainer)],
    ["Mermaid rendering", () => initializeMermaidIfNeeded(slidesContainer)],
    ["math rendering", () => renderMathContent(slidesContainer)],
    ["code highlighting", () => highlightCodeIfNeeded(slidesContainer)],
  ];
  for (const [label, runStage] of hydrationStages) {
    try {
      await runStage();
    } catch (error) {
      console.warn(`Hot-reload ${label} warning:`, error);
    }
    if (token !== hotReloadToken) return;
  }
  activeScheduleLayoutAudit?.();
}

/**
 * Return the primary Reveal.js slides container, excluding any overview thumbnail clones.
 */
function getPrimarySlidesContainer() {
  return document.querySelector("body > .reveal .slides");
}

const NON_EDITABLE_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * Determine whether a keyboard event originated inside an editable field.
 */
function isEditableEventTarget(target) {
  if (!target || typeof target !== "object") {
    return false;
  }

  const element = target.nodeType === 1 ? target : target.parentElement || null;
  if (!element) {
    return false;
  }

  if (element.isContentEditable) {
    return true;
  }

  const formControl = element.closest?.("input, textarea, select");
  if (formControl) {
    if (formControl.tagName?.toLowerCase() === "input") {
      const type = (formControl.getAttribute("type") || "text").toLowerCase();
      return !NON_EDITABLE_INPUT_TYPES.has(type);
    }
    return true;
  }

  const editableAncestor = element.closest?.("[contenteditable]");
  if (editableAncestor) {
    return editableAncestor.getAttribute("contenteditable") !== "false";
  }

  return false;
}

/**
 * Bind a single capture-phase keyboard handler for Escape modal/pause/overview
 * precedence and the `O` slide overview toggle.
 */
function bindGlobalEscapeAndOverviewShortcuts() {
  if (escapeAndOverviewShortcutsBound) {
    return;
  }

  escapeAndOverviewShortcutsBound = true;

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }

      if (event.key === "Escape") {
        // Dismiss open overlays even when focus is inside their controls (e.g. Settings inputs)
        const auditOverlay = document.getElementById("layout-audit-overlay");
        if (auditOverlay?.classList.contains("visible")) {
          auditOverlay.classList.remove("visible");
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        const shortcutsOverlay = document.getElementById("shortcuts-overlay");
        if (shortcutsOverlay?.classList.contains("visible")) {
          shortcutsOverlay.classList.remove("visible");
          document.getElementById("shortcuts-btn")?.classList.remove("active");
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        const settingsPanel = document.getElementById("settings-panel");
        if (settingsPanel?.classList.contains("visible")) {
          settingsPanel.classList.remove("visible");
          document.getElementById("settings-btn")?.classList.remove("active");
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        if (slideOverviewInstance?.isOpen?.()) {
          slideOverviewInstance.close();
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        if (revealInstance?.isPaused?.()) {
          revealInstance.togglePause(false);
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        if (isEditableEventTarget(event.target)) {
          if (document.getElementById("companion-editor-drawer")?.contains(event.target)) {
            document.activeElement?.blur?.();
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }

        if (companionEditorInstance?.isOpen?.()) {
          companionEditorInstance.close();
          event.preventDefault();
          event.stopPropagation();
          return;
        }

        if (
          !isExportMode &&
          presentationRole !== "audience" &&
          presentationRole !== "presenter" &&
          slideOverviewInstance
        ) {
          slideOverviewInstance.toggle();
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (
        isEditableEventTarget(event.target) ||
        document.getElementById("companion-editor-drawer")?.contains(event.target)
      ) {
        return;
      }

      const hasBlockingOverlay = () =>
        Boolean(
          revealInstance?.isPaused?.() ||
            document
              .getElementById("layout-audit-overlay")
              ?.classList.contains("visible") ||
            document
              .getElementById("shortcuts-overlay")
              ?.classList.contains("visible") ||
            document
              .getElementById("settings-panel")
              ?.classList.contains("visible"),
        );

      if (event.key.toLowerCase() === "e") {
        if (
          isExportMode ||
          presentationRole === "audience" ||
          presentationRole === "presenter" ||
          !companionEditorInstance ||
          slideOverviewInstance?.isOpen?.() ||
          hasBlockingOverlay()
        ) {
          return;
        }

        companionEditorInstance.toggle();
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (event.key.toLowerCase() === "o") {
        if (
          isExportMode ||
          presentationRole === "audience" ||
          presentationRole === "presenter" ||
          !slideOverviewInstance
        ) {
          return;
        }

        if (!slideOverviewInstance.isOpen() && hasBlockingOverlay()) {
          return;
        }

        slideOverviewInstance.toggle();
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
}

/**
 * Normalize Mermaid SVG output so large diagrams scale predictably inside slides.
 */
function normalizeMermaidDiagrams(root = getPrimarySlidesContainer()) {
  if (!root) {
    return;
  }

  root.querySelectorAll(".mermaid svg").forEach((svg) => {
    const width = Number.parseFloat(svg.getAttribute("width"));
    const height = Number.parseFloat(svg.getAttribute("height"));

    if (
      !svg.getAttribute("viewBox") &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    ) {
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    }

    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.style.width = "100%";
    svg.style.height = "auto";
    svg.style.maxWidth = "100%";
  });
}

async function renderMathContent(root) {
  const mathTargets = Array.from(
    root.querySelectorAll(
      [
        ".text-element",
        ".bullet-list",
        ".callout-content",
        ".callout-title",
        ".image-caption",
        ".table-caption",
        ".code-caption",
      ].join(", "),
    ),
  ).filter((element) => containsMathSyntax(element.textContent));

  if (mathTargets.length === 0) {
    return;
  }

  const renderMathInElement = await loadMathRenderer();

  mathTargets.forEach((element) => {
    renderMathInElement(element, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
        { left: "\\(", right: "\\)", display: false },
        { left: "\\[", right: "\\]", display: true },
      ],
      throwOnError: false,
      strict: "ignore",
      ignoredTags: [
        "script",
        "noscript",
        "style",
        "textarea",
        "pre",
        "code",
        "option",
      ],
    });
  });
}

async function initializeMermaidIfNeeded(root) {
  if (!root.querySelector(".mermaid")) {
    return;
  }

  const mermaid = await loadMermaid();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "loose",
    theme: "base",
    themeVariables: {
      primaryColor: "#2563EB",
      primaryTextColor: "#1E293B",
      primaryBorderColor: "#E2E8F0",
      lineColor: "#64748B",
      background: "#F8FAFC",
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    },
    flowchart: {
      htmlLabels: true,
      curve: "basis",
      useMaxWidth: true,
      padding: 20,
    },
  });

  await mermaid.run({
    nodes: Array.from(root.querySelectorAll(".mermaid")),
  });

  normalizeMermaidDiagrams(root);
}

async function highlightCodeIfNeeded(root) {
  const codeBlocks = Array.from(
    root.querySelectorAll(
      'code[class^="language-"], code[class*=" language-"]',
    ),
  );
  if (codeBlocks.length === 0) {
    return;
  }

  const Prism = await loadPrism();
  Prism.highlightAll();
}

function containsMathSyntax(text = "") {
  return /(\$\$[\s\S]+?\$\$)|(\$(?!\s)[^$\n]+\$)|(\\\([\s\S]+?\\\))|(\\\[[\s\S]+?\\\])/.test(
    text,
  );
}

async function loadMermaid() {
  if (!mermaidLoaderPromise) {
    mermaidLoaderPromise = import("mermaid").then((module) => module.default);
  }

  return mermaidLoaderPromise;
}

async function loadPrism() {
  if (!prismLoaderPromise) {
    prismLoaderPromise = (async () => {
      const Prism = (await import("prismjs")).default;
      await Promise.all([
        import("prismjs/components/prism-javascript"),
        import("prismjs/components/prism-typescript"),
        import("prismjs/components/prism-python"),
        import("prismjs/components/prism-java"),
        import("prismjs/components/prism-go"),
        import("prismjs/components/prism-rust"),
        import("prismjs/components/prism-json"),
        import("prismjs/components/prism-css"),
        import("prismjs/components/prism-markup"),
      ]);
      return Prism;
    })();
  }

  return prismLoaderPromise;
}

async function loadMathRenderer() {
  if (!mathRendererPromise) {
    mathRendererPromise = (async () => {
      await import("katex/dist/katex.min.css");
      const module = await import("katex/contrib/auto-render/auto-render.js");
      return module.default;
    })();
  }

  return mathRendererPromise;
}

/**
 * Resolve image metadata before the deck becomes visible.
 */
async function hydrateRenderedImages(root) {
  const images = Array.from(root.querySelectorAll(".image-element img"));

  if (isExportMode) {
    images.forEach((img) => {
      img.loading = "eager";
    });
    await Promise.all(images.map(prepareRenderedImage));
    return;
  }

  const initialSlide = getInitialSlideElement(root);
  const initialImages = initialSlide
    ? Array.from(initialSlide.querySelectorAll(".image-element img"))
    : [];
  const deferredImages = images.filter((img) => !initialImages.includes(img));

  initialImages.forEach((img) => {
    img.loading = "eager";
  });

  deferredImages.forEach((img) => {
    void prepareRenderedImage(img);
  });

  await Promise.all(initialImages.map(prepareRenderedImage));
}

async function prepareRenderedImage(img) {
  await waitForImageReady(img);

  if (!img.naturalWidth || !img.naturalHeight) {
    return;
  }

  img.setAttribute("width", String(img.naturalWidth));
  img.setAttribute("height", String(img.naturalHeight));

  const figure = img.closest(".image-element");
  if (figure) {
    figure.dataset.imageReady = "true";
    figure.style.setProperty("--image-natural-width", `${img.naturalWidth}px`);
    figure.style.setProperty(
      "--image-natural-height",
      `${img.naturalHeight}px`,
    );
  }
}

function waitForImageReady(img) {
  if (img.complete && img.naturalWidth > 0) {
    return img.decode ? img.decode().catch(() => {}) : Promise.resolve();
  }

  return new Promise((resolve) => {
    const finish = () => resolve();
    img.addEventListener("load", finish, { once: true });
    img.addEventListener("error", finish, { once: true });
  });
}

async function prepareExportRendering(reveal, slidesContainer, built) {
  await waitForDocumentFonts();

  if (exportMode === "pdf") {
    await waitForPdfPages(reveal);
  } else {
    await preloadExportSlides(reveal, slidesContainer);
  }

  await waitForAnimationFrames(2);
  markExportReady(reveal, built);
}

async function preloadExportSlides(reveal, root) {
  const totalSlides =
    typeof reveal.getTotalSlides === "function"
      ? reveal.getTotalSlides()
      : root.querySelectorAll(".reveal .slides > section").length;
  const initialState =
    typeof reveal.getState === "function"
      ? reveal.getState()
      : { indexf: 0, indexh: 0, indexv: 0 };
  const images = Array.from(root.querySelectorAll(".image-element img"));

  for (let index = 0; index < totalSlides; index += 1) {
    reveal.slide(index);
    await waitForAnimationFrames(2);
  }

  await Promise.all(images.map(prepareRenderedImage));
  reveal.slide(initialState.indexh, initialState.indexv, initialState.indexf);
}

function waitForDocumentFonts() {
  if (document.fonts?.ready) {
    return document.fonts.ready.catch(() => {});
  }

  return Promise.resolve();
}

async function waitForPdfPages(reveal) {
  const totalSlides =
    typeof reveal.getTotalSlides === "function" ? reveal.getTotalSlides() : 0;
  const deadline = Date.now() + 10000;

  while (Date.now() < deadline) {
    const pdfPageCount = document.querySelectorAll(
      ".reveal .slides .pdf-page",
    ).length;
    if (pdfPageCount >= totalSlides && totalSlides > 0) {
      return;
    }

    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }

  throw new Error("Timed out while preparing Reveal print pages.");
}

function waitForAnimationFrames(count = 1) {
  let remaining = Math.max(count, 1);

  return new Promise((resolve) => {
    const tick = () => {
      remaining -= 1;

      if (remaining <= 0) {
        resolve();
        return;
      }

      requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
  });
}

function markExportReady(reveal, built) {
  const totalSlides =
    typeof reveal.getTotalSlides === "function" ? reveal.getTotalSlides() : 0;

  window.__presentationExport = {
    dimensions: built.dimensions,
    format: exportMode,
    ready: true,
    totalSlides,
  };
  document.body.dataset.exportReady = "true";
}

function getInitialSlideElement(root) {
  const present = root.querySelector("section.present");
  if (present) return present;
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (!hash) {
    return root.querySelector("section");
  }

  return (
    root.querySelector(`section#${CSS.escape(decodeURIComponent(hash))}`) ||
    root.querySelector("section")
  );
}

/**
 * Create keyboard shortcuts help button and overlay.
 */
function createShortcutsHelp() {
  if (document.getElementById("shortcuts-btn")) {
    return;
  }

  const shortcuts = [
    { key: ",", description: "Open presentation settings" },
    { key: "E", description: "Toggle companion editor" },
    { key: "P", description: "Toggle presentation mode" },
    {
      key: "S",
      description: canOpenCompanionViews()
        ? "Open presenter view"
        : "Presenter view (URL-backed decks only)",
    },
    { key: "O", description: "Slide overview" },
    { key: "F", description: "Fullscreen" },
    { key: "Esc", description: "Toggle slide overview / close overlay" },
    { key: "\u2190 \u2192", description: "Navigate slides" },
    { key: "Home", description: "First slide" },
    { key: "End", description: "Last slide" },
    { key: "B / .", description: "Blackout screen" },
    { key: "?", description: "Toggle this help" },
  ];

  const overlay = document.createElement("div");
  overlay.id = "shortcuts-overlay";
  overlay.innerHTML = `
    <div class="shortcuts-panel">
      <h3>Keyboard Shortcuts</h3>
      <dl>
        ${shortcuts
          .map(
            (shortcut) => `
          <div class="shortcut-row">
            <dt><kbd>${shortcut.key}</kbd></dt>
            <dd>${shortcut.description}</dd>
          </div>
        `,
          )
          .join("")}
      </dl>
      <p class="shortcuts-dismiss">Press <kbd>?</kbd> or <kbd>Esc</kbd> to close</p>
    </div>
  `;
  document.body.appendChild(overlay);

  const button = document.createElement("button");
  button.id = "shortcuts-btn";
  button.type = "button";
  button.setAttribute("aria-label", "Keyboard shortcuts");
  button.textContent = "?";
  document.body.appendChild(button);

  function toggle() {
    const visible = overlay.classList.toggle("visible");
    button.classList.toggle("active", visible);
  }

  function hide() {
    overlay.classList.remove("visible");
    button.classList.remove("active");
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    toggle();
  });

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) {
      hide();
    }
  });

  document.addEventListener(
    "keydown",
    (event) => {
      if (
        isEditableEventTarget(event.target) ||
        event.target?.closest?.("#companion-editor-drawer") ||
        document.body.dataset.overviewOpen === "true"
      ) {
        return;
      }

      if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        toggle();
      }
    },
    true,
  );
}

function createSettingsControls(auditControls) {
  if (presentationRole === "audience") {
    return null;
  }

  const existingButton = document.getElementById("settings-btn");
  const existingPanel = document.getElementById("settings-panel");
  if (existingButton && existingPanel) {
    syncSettingsControls();
    return { button: existingButton, panel: existingPanel };
  }

  const button = document.createElement("button");
  button.id = "settings-btn";
  button.type = "button";
  button.setAttribute("aria-label", "Presentation settings");
  button.textContent = "Settings";
  document.body.appendChild(button);

  const panel = document.createElement("div");
  panel.id = "settings-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.innerHTML = `
    <div class="settings-panel-card">
      <h3>Presentation Settings</h3>
      <div class="settings-section">
        <p class="settings-section-title">Mode</p>
        <label class="settings-choice">
          <input type="radio" name="presentation-mode" value="authoring">
          <span>Authoring</span>
        </label>
        <label class="settings-choice">
          <input type="radio" name="presentation-mode" value="presentation">
          <span>Presentation</span>
        </label>
      </div>
      <div class="settings-section">
        <p class="settings-section-title">Diagnostics</p>
        <label class="settings-toggle">
          <input type="checkbox" id="settings-warnings-toggle">
          <span>Show warnings and fit overlays</span>
        </label>
      </div>
      <div class="settings-section">
        <p class="settings-section-title">Presenter Tools</p>
        <button type="button" data-settings-action="editor">Open Companion Editor (E)</button>
        <button type="button" data-settings-action="presenter">Open Presenter View</button>
        <button type="button" data-settings-action="audience">Open Audience Screen</button>
        <button type="button" data-settings-action="shortcuts">Keyboard Shortcuts</button>
      </div>
      <div class="settings-section">
        <p class="settings-section-title">Deck</p>
        <button type="button" id="open-another-deck-btn" data-settings-action="open-another-deck">Open Another Deck</button>
      </div>
    </div>
  `;
  document.body.appendChild(panel);

  const closeSettings = () => {
    panel.classList.remove("visible");
    button.classList.remove("active");
  };

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    panel.classList.toggle("visible");
    button.classList.toggle("active", panel.classList.contains("visible"));
    syncSettingsControls();
  });

  panel.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  panel.querySelectorAll('input[name="presentation-mode"]').forEach((input) => {
    input.addEventListener("change", (event) => {
      applyPresentationMode(
        event.target.value === "presentation",
        auditControls,
      );
    });
  });

  panel
    .querySelector("#settings-warnings-toggle")
    .addEventListener("change", (event) => {
      applyWarningsVisibility(event.target.checked, auditControls);
    });

  panel
    .querySelector('[data-settings-action="editor"]')
    ?.addEventListener("click", () => {
      closeSettings();
      companionEditorInstance?.open?.();
    });

  panel
    .querySelector('[data-settings-action="presenter"]')
    .addEventListener("click", () => {
      closeSettings();
      applyPresentationMode(true, auditControls);
      openPresenterView();
    });

  panel
    .querySelector('[data-settings-action="audience"]')
    .addEventListener("click", () => {
      closeSettings();
      openAudienceScreen();
    });

  panel
    .querySelector('[data-settings-action="shortcuts"]')
    .addEventListener("click", () => {
      closeSettings();
      document.getElementById("shortcuts-btn")?.click();
    });

  panel
    .querySelector('[data-settings-action="open-another-deck"]')
    .addEventListener("click", () => {
      closeSettings();
      revokeLocalDeckObjectUrls();
      window.location.assign("./");
    });

  document.addEventListener("click", (event) => {
    if (!panel.contains(event.target) && event.target !== button) {
      closeSettings();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (
      isEditableEventTarget(event.target) ||
      document.body.dataset.overviewOpen === "true"
    ) {
      return;
    }

    if (
      event.key.toLowerCase() === "p" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      applyPresentationMode(!presentationModeEnabled, auditControls);
    } else if (
      event.key.toLowerCase() === "s" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      closeSettings();
      applyPresentationMode(true, auditControls);
      openPresenterView();
    } else if (
      event.key === "," &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      panel.classList.toggle("visible");
      button.classList.toggle("active", panel.classList.contains("visible"));
      syncSettingsControls();
    }
  });

  syncSettingsControls();
  return { button, panel };
}

function applyPresentationMode(enabled, auditControls, options = {}) {
  const { persist = true } = options;
  presentationModeEnabled = enabled;
  document.body.classList.toggle("presentation-mode", enabled);
  document.body.dataset.presentationMode = enabled
    ? "presentation"
    : "authoring";
  syncSettingsControls();

  if (persist) {
    window.localStorage.setItem(
      PRESENTATION_MODE_STORAGE_KEY,
      enabled ? "presentation" : "authoring",
    );
  }

  if (enabled && auditControls?.overlay) {
    auditControls.overlay.classList.remove("visible");
  }
  if (enabled && companionEditorInstance?.isOpen?.()) {
    companionEditorInstance.close();
  }

  publishPresentationState();
  publishAgentReport();

  if (auditControls) {
    updateLayoutAudit(auditControls);
  }
}

function applyWarningsVisibility(enabled, auditControls, options = {}) {
  const { persist = true } = options;
  warningsVisible = enabled;
  document.body.classList.toggle("warnings-hidden", !enabled);
  syncSettingsControls();

  if (persist) {
    window.localStorage.setItem(
      WARNINGS_VISIBILITY_STORAGE_KEY,
      enabled ? "visible" : "hidden",
    );
  }

  if (!enabled && auditControls?.overlay) {
    auditControls.overlay.classList.remove("visible");
  }

  publishPresentationState();
  publishAgentReport();

  if (auditControls) {
    updateLayoutAudit(auditControls);
  }
}

function syncSettingsControls() {
  const button = document.getElementById("settings-btn");
  const panel = document.getElementById("settings-panel");
  if (!button || !panel) {
    return;
  }

  button.classList.toggle("active", panel.classList.contains("visible"));
  button.title = presentationModeEnabled
    ? "Presentation mode is active. Open settings to change delivery options."
    : "Authoring mode is active. Open settings to change delivery options.";

  const modeValue = presentationModeEnabled ? "presentation" : "authoring";
  panel.querySelectorAll('input[name="presentation-mode"]').forEach((input) => {
    input.checked = input.value === modeValue;
  });

  const warningsToggle = panel.querySelector("#settings-warnings-toggle");
  if (warningsToggle) {
    warningsToggle.checked = warningsVisible;
    warningsToggle.disabled = presentationRole === "audience";
  }

  const companionViewsAvailable = canOpenCompanionViews();
  panel
    .querySelectorAll(
      '[data-settings-action="presenter"], [data-settings-action="audience"]',
    )
    .forEach((buttonEl) => {
      buttonEl.disabled = !companionViewsAvailable;
      buttonEl.title = companionViewsAvailable
        ? ""
        : "Companion presenter and audience windows are only available when the deck is loaded from a URL.";
    });
}

function openPresenterView() {
  if (!canOpenCompanionViews()) {
    window.alert(
      "Presenter view is only available for URL-backed decks. Use a served URL or the CLI when you need companion windows.",
    );
    return;
  }
  const presenterUrl = buildCompanionPresentationURL("presenter");
  const presenterWindow = window.open(
    presenterUrl.toString(),
    "agentic-presenter-view",
  );
  if (!presenterWindow) {
    window.alert(
      "Presenter view popup failed to open. Please allow popups and try again.",
    );
  }
}

function openAudienceScreen() {
  if (!canOpenCompanionViews()) {
    window.alert(
      "Audience screen is only available for URL-backed decks. Use a served URL or the CLI when you need companion windows.",
    );
    return;
  }
  const audienceUrl = buildCompanionPresentationURL("audience");
  window.open(audienceUrl.toString(), "agentic-audience-screen");
}

function buildCompanionPresentationURL(role, options = {}) {
  const { state = null, sync = true } = options;
  const url = new URL(window.location.href);
  url.searchParams.set("presentation", presentationPath);
  url.searchParams.set("role", role);
  url.searchParams.set("mode", "presentation");
  url.searchParams.set("warnings", "hidden");

  if (!sync) {
    url.searchParams.set("sync", "off");
  }

  const currentState = state || revealInstance?.getState?.();
  if (currentState && Number.isInteger(currentState.indexh)) {
    const parts = [currentState.indexh, currentState.indexv || 0];
    if (Number.isInteger(currentState.indexf) && currentState.indexf >= 0) {
      parts.push(currentState.indexf);
    }
    url.hash = `#/${parts.join("/")}`;
  } else if (window.location.hash) {
    url.hash = window.location.hash;
  }

  return url;
}

function canOpenCompanionViews() {
  return presentationSourceKind === "remote";
}

function renderPresenterView(built, slides) {
  document.body.classList.add("presenter-screen");
  document.body.innerHTML = `
    <div id="presenter-root">
      <section class="presenter-preview-panel">
        <div class="presenter-toolbar">
          <div>
            <p class="presenter-kicker">Presenter View</p>
            <h1>${escapeHtml(built.metadata.title || "Presentation")}</h1>
          </div>
          <div class="presenter-toolbar-meta">
            <div class="presenter-status" data-presenter-slide-status>Slide 1 of ${slides.length}</div>
            <div class="presenter-status" data-presenter-fragment-status>Fragment 0</div>
          </div>
        </div>
        <div class="presenter-preview-frame" style="aspect-ratio: ${built.dimensions.width} / ${built.dimensions.height};">
          <iframe
            src="${escapeHtml(buildCompanionPresentationURL("audience").toString())}"
            title="Live presentation preview"
            data-presenter-preview
          ></iframe>
        </div>
      </section>
      <aside class="presenter-sidebar">
        <section class="presenter-card">
          <p class="presenter-card-label">Current Slide</p>
          <h2 data-presenter-current-title></h2>
        </section>
        <section class="presenter-card">
          <p class="presenter-card-label">Speaker Notes</p>
          <div class="presenter-notes" data-presenter-notes></div>
        </section>
        <section class="presenter-card">
          <p class="presenter-card-label">Up Next</p>
          <div class="presenter-next-preview-frame" style="aspect-ratio: ${built.dimensions.width} / ${built.dimensions.height};">
            <iframe
              src="${escapeHtml(buildCompanionPresentationURL("audience", { sync: false }).toString())}"
              title="Next action preview"
              data-presenter-next-preview
            ></iframe>
          </div>
          <div class="presenter-up-next" data-presenter-next></div>
        </section>
      </aside>
    </div>
  `;

  document
    .querySelector("[data-presenter-preview]")
    ?.addEventListener("load", () => {
      syncPresenterViewFromLivePreview();
      startPresenterLivePreviewPolling();
    });
  document
    .querySelector("[data-presenter-next-preview]")
    ?.addEventListener("load", () => {
      syncPresenterNextPreview();
    });
  updatePresenterView(getPresentationStateFromHash(window.location.hash));
  startPresenterLivePreviewPolling();
}

function buildPresenterSlides(presentationData) {
  const slides = presentationData?.presentation?.slides || [];

  return slides.map((slide, index) => ({
    number: index + 1,
    title: derivePresenterSlideTitle(slide, index),
    actions: derivePresenterActions(slide),
    notesHtml: slide.speakerNotes?.trim()
      ? markdownToHtml(slide.speakerNotes)
      : '<p class="presenter-empty-notes">No speaker notes for this slide.</p>',
  }));
}

function derivePresenterSlideTitle(slide, index) {
  if (slide?.title?.trim()) {
    return slide.title.trim();
  }

  const firstTextElement = slide?.elements?.find(
    (element) => element.type === "text" && typeof element.content === "string",
  );
  const fallbackText = stripMarkdown(firstTextElement?.content || "").trim();
  return fallbackText || `Slide ${index + 1}`;
}

function stripMarkdown(text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_>#-]/g, " ")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ");
}

function derivePresenterActions(slide) {
  const actions = [];
  let implicitIndex = 0;

  (slide?.elements || []).forEach((element) => {
    collectElementPresenterActions(element, actions, () => implicitIndex++);
  });

  const groupedActions = new Map();
  actions.forEach((action) => {
    const existing = groupedActions.get(action.index) || [];
    existing.push(action.label);
    groupedActions.set(action.index, existing);
  });

  return Array.from(groupedActions.entries())
    .sort(([a], [b]) => a - b)
    .map(([index, labels]) => ({
      index,
      labels,
    }));
}

function collectElementPresenterActions(element, actions, nextImplicitIndex) {
  if (!element) {
    return;
  }

  if (element.animation?.fragment) {
    actions.push({
      index: getPresenterActionIndex(element.animation, nextImplicitIndex),
      label: describePresenterElementAction(element),
    });
  }

  if (element.type === "bullets") {
    (element.items || []).forEach((item) => {
      collectBulletPresenterActions(item, actions, nextImplicitIndex);
    });
  }
}

function collectBulletPresenterActions(item, actions, nextImplicitIndex) {
  const bulletItem =
    typeof item === "string" ? { text: item, children: [] } : item;

  if (bulletItem.animation?.fragment) {
    actions.push({
      index: getPresenterActionIndex(bulletItem.animation, nextImplicitIndex),
      label: truncatePresenterActionText(stripMarkdown(bulletItem.text || "")),
    });
  }

  (bulletItem.children || []).forEach((child) => {
    collectBulletPresenterActions(child, actions, nextImplicitIndex);
  });
}

function getPresenterActionIndex(animation, nextImplicitIndex) {
  return Number.isFinite(animation.index)
    ? animation.index
    : nextImplicitIndex();
}

function describePresenterElementAction(element) {
  switch (element.type) {
    case "text":
      return truncatePresenterActionText(stripMarkdown(element.content || ""));
    case "image":
      return truncatePresenterActionText(
        element.caption || element.alt || "Image",
      );
    case "callout":
      return truncatePresenterActionText(
        element.title || stripMarkdown(element.content || "") || "Callout",
      );
    case "code":
      return truncatePresenterActionText(
        element.caption || `${element.language || "Code"} block`,
      );
    case "table":
      return truncatePresenterActionText(element.caption || "Table");
    case "mermaid":
      return "Diagram";
    case "bullets":
      return "Bullet list";
    default:
      return "Fragment";
  }
}

function truncatePresenterActionText(text) {
  const normalized = `${text || ""}`.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "Fragment";
  }

  return normalized.length > 96 ? `${normalized.slice(0, 93)}...` : normalized;
}

function getPresentationStateFromHash(hash) {
  const match = hash.match(/^#\/(\d+)(?:\/(\d+))?(?:\/(\d+))?/);
  if (!match) {
    return { indexh: 0, indexv: 0, indexf: -1 };
  }

  return {
    indexh: Number.parseInt(match[1], 10) || 0,
    indexv: Number.parseInt(match[2] || "0", 10) || 0,
    indexf: Number.parseInt(match[3] || "-1", 10),
  };
}

function updatePresenterView(state = { indexh: 0, indexv: 0, indexf: -1 }) {
  if (presentationRole !== "presenter" || presenterSlides.length === 0) {
    return;
  }

  latestPresenterState = normalizePresenterState(state);
  const slideIndex = Math.min(
    Math.max(latestPresenterState.indexh || 0, 0),
    presenterSlides.length - 1,
  );
  const currentSlide = presenterSlides[slideIndex];
  const nextSlide = presenterSlides[slideIndex + 1] || null;
  const nextAction = getNextPresenterAction(
    currentSlide,
    latestPresenterState.indexf,
  );
  const nextState = getNextPresenterState(
    latestPresenterState,
    nextAction,
    nextSlide,
  );
  latestPresenterNextState = nextState;
  const currentTitle = document.querySelector("[data-presenter-current-title]");
  const notes = document.querySelector("[data-presenter-notes]");
  const next = document.querySelector("[data-presenter-next]");
  const slideStatus = document.querySelector("[data-presenter-slide-status]");
  const fragmentStatus = document.querySelector(
    "[data-presenter-fragment-status]",
  );

  if (currentTitle) {
    currentTitle.textContent = currentSlide.title;
  }

  if (notes) {
    notes.innerHTML = currentSlide.notesHtml;
  }

  if (next) {
    next.innerHTML = renderPresenterNextAction(nextAction, nextSlide);
  }

  if (slideStatus) {
    slideStatus.textContent = `Slide ${currentSlide.number} of ${presenterSlides.length}`;
  }

  if (fragmentStatus) {
    const visibleActions = currentSlide.actions.filter(
      (action) => action.index <= latestPresenterState.indexf,
    ).length;
    fragmentStatus.textContent = `Action ${visibleActions} of ${currentSlide.actions.length}`;
  }

  syncPresenterNextPreview(nextState);
}

function syncPresenterViewFromLivePreview(attempt = 0) {
  const liveReveal = document.querySelector("[data-presenter-preview]")
    ?.contentWindow?.Reveal;

  if (!liveReveal || liveReveal.isReady?.() === false) {
    schedulePresenterLivePreviewSyncRetry(attempt);
    return;
  }

  const liveState = liveReveal.getState?.();
  if (liveState && Number.isInteger(liveState.indexh)) {
    updatePresenterView(liveState);
  }
}

function startPresenterLivePreviewPolling() {
  if (presenterLivePreviewPollId !== null) {
    return;
  }

  presenterLivePreviewPollId = window.setInterval(() => {
    const liveReveal = document.querySelector("[data-presenter-preview]")
      ?.contentWindow?.Reveal;

    if (!liveReveal || liveReveal.isReady?.() === false) {
      return;
    }

    const liveState = liveReveal.getState?.();
    if (
      liveState &&
      Number.isInteger(liveState.indexh) &&
      !presenterStatesMatch(liveState, latestPresenterState)
    ) {
      updatePresenterView(liveState);
    }
  }, 150);
}

function presenterStatesMatch(a, b) {
  return (
    (a?.indexh ?? 0) === (b?.indexh ?? 0) &&
    (a?.indexv ?? 0) === (b?.indexv ?? 0) &&
    (a?.indexf ?? -1) === (b?.indexf ?? -1)
  );
}

function schedulePresenterLivePreviewSyncRetry(attempt) {
  if (attempt >= 20) {
    return;
  }

  window.setTimeout(() => {
    syncPresenterViewFromLivePreview(attempt + 1);
  }, 100);
}

function getNextPresenterAction(slide, currentFragmentIndex = -1) {
  const fragmentIndex = Number.isFinite(currentFragmentIndex)
    ? currentFragmentIndex
    : -1;

  return slide.actions.find((action) => action.index > fragmentIndex) || null;
}

function normalizePresenterState(state) {
  return {
    indexh: Number.isInteger(state?.indexh) ? state.indexh : 0,
    indexv: Number.isInteger(state?.indexv) ? state.indexv : 0,
    indexf: Number.isInteger(state?.indexf) ? state.indexf : -1,
  };
}

function getNextPresenterState(currentState, nextAction, nextSlide) {
  if (nextAction) {
    return {
      ...currentState,
      indexf: nextAction.index,
    };
  }

  if (nextSlide) {
    return {
      ...currentState,
      indexh: currentState.indexh + 1,
      indexv: 0,
      indexf: -1,
    };
  }

  return currentState;
}

function syncPresenterNextPreview(
  nextState = latestPresenterNextState,
  attempt = 0,
) {
  const iframe = document.querySelector("[data-presenter-next-preview]");
  const targetState = nextState || latestPresenterNextState;
  const previewReveal = iframe?.contentWindow?.Reveal;

  if (!targetState) {
    return;
  }

  if (!previewReveal || previewReveal.isReady?.() === false) {
    schedulePresenterNextPreviewRetry(attempt);
    return;
  }

  try {
    if (typeof previewReveal.slide === "function") {
      previewReveal.layout?.();
      previewReveal.slide(targetState.indexh, targetState.indexv);
      schedulePresenterNextPreviewFragmentSync(targetState, 0);
      return;
    }

    previewReveal.setState?.(targetState);
  } catch {
    schedulePresenterNextPreviewRetry(attempt);
  }
}

function schedulePresenterNextPreviewFragmentSync(targetState, attempt) {
  window.setTimeout(() => {
    syncPresenterNextPreviewFragments(targetState, attempt);
  }, 50);
}

function syncPresenterNextPreviewFragments(targetState, attempt = 0) {
  const iframe = document.querySelector("[data-presenter-next-preview]");
  const previewReveal = iframe?.contentWindow?.Reveal;

  if (!previewReveal || previewReveal.isReady?.() === false) {
    schedulePresenterNextPreviewRetry(attempt);
    return;
  }

  const currentState = previewReveal.getState?.() || {};
  if (
    currentState.indexh !== targetState.indexh ||
    (currentState.indexv || 0) !== targetState.indexv
  ) {
    schedulePresenterNextPreviewRetry(attempt);
    return;
  }

  applyPresenterPreviewFragmentState(iframe.contentDocument, targetState);
  previewReveal.layout?.();
}

function applyPresenterPreviewFragmentState(previewDocument, targetState) {
  const fragments = Array.from(
    previewDocument?.querySelectorAll(".present .fragment") || [],
  );

  fragments.forEach((fragment, index) => {
    const explicitIndex = Number.parseInt(
      fragment.getAttribute("data-fragment-index") || "",
      10,
    );
    const fragmentIndex = Number.isInteger(explicitIndex)
      ? explicitIndex
      : index;
    const isVisible = fragmentIndex <= targetState.indexf;
    const isCurrent = fragmentIndex === targetState.indexf;

    fragment.classList.toggle("visible", isVisible);
    fragment.classList.toggle("current-fragment", isCurrent);
    fragment.style.opacity = isVisible ? "1" : "";
    fragment.style.visibility = isVisible ? "visible" : "";
    fragment.style.transform = isVisible ? "none" : "";
  });
}

function schedulePresenterNextPreviewRetry(attempt) {
  if (attempt >= 20) {
    return;
  }

  window.setTimeout(() => {
    syncPresenterNextPreview(latestPresenterNextState, attempt + 1);
  }, 100);
}

function renderPresenterNextAction(nextAction, nextSlide) {
  if (nextAction) {
    const labels = nextAction.labels
      .map((label) => `<li>${escapeHtml(label)}</li>`)
      .join("");
    const detail =
      nextAction.labels.length === 1
        ? "Reveal next fragment"
        : `Reveal ${nextAction.labels.length} fragments`;

    return `
      <strong>${escapeHtml(detail)}</strong>
      <ul class="presenter-next-actions">${labels}</ul>
    `;
  }

  if (nextSlide) {
    return `<strong>${escapeHtml(nextSlide.title)}</strong><span>Slide ${nextSlide.number}</span>`;
  }

  return '<span class="presenter-empty-notes">End of deck</span>';
}

function setupPresenterSync() {
  if (!window.BroadcastChannel) {
    return;
  }

  const channelName = `agentic-presentation-sync:${presentationPath}`;
  presentationSyncChannel = new BroadcastChannel(channelName);
  presentationSyncChannel.addEventListener("message", (event) => {
    const payload = event.data;
    if (payload?.type !== "state" || !payload.state) {
      return;
    }

    updatePresenterView(payload.state);
  });
}

/**
 * Build the author-facing layout audit UI.
 */
function createLayoutAuditControls() {
  const existingButton = document.getElementById("layout-audit-btn");
  const existingOverlay = document.getElementById("layout-audit-overlay");

  if (existingButton && existingOverlay) {
    return {
      button: existingButton,
      overlay: existingOverlay,
      summary: existingOverlay.querySelector("[data-layout-audit-summary]"),
      list: existingOverlay.querySelector("[data-layout-audit-list]"),
    };
  }

  const button = document.createElement("button");
  button.id = "layout-audit-btn";
  button.type = "button";
  button.hidden = true;
  button.setAttribute("aria-label", "Open presentation audit");
  document.body.appendChild(button);

  const overlay = document.createElement("div");
  overlay.id = "layout-audit-overlay";
  overlay.innerHTML = `
    <div class="layout-audit-panel" role="dialog" aria-modal="true" aria-labelledby="layout-audit-title">
      <h3 id="layout-audit-title">Presentation Audit</h3>
      <p data-layout-audit-summary>No layout issues or author warnings detected.</p>
      <div class="layout-audit-list" data-layout-audit-list></div>
    </div>
  `;
  document.body.appendChild(overlay);

  const summary = overlay.querySelector("[data-layout-audit-summary]");
  const list = overlay.querySelector("[data-layout-audit-list]");

  button.addEventListener("click", () => {
    overlay.classList.add("visible");
  });

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) {
      overlay.classList.remove("visible");
    }
  });

  return { button, overlay, summary, list };
}

/**
 * Schedule layout audit work into a single animation frame.
 */
function createLayoutAuditScheduler(
  revealInstance,
  controls,
  slidesContainer = getPrimarySlidesContainer(),
) {
  let frame = null;

  return function scheduleLayoutAudit() {
    if (frame !== null) {
      cancelAnimationFrame(frame);
    }

    frame = requestAnimationFrame(() => {
      frame = null;
      if (document.body.dataset.overviewOpen === "true") {
        return;
      }
      updateResponsiveMediaLayout(slidesContainer);
      revealInstance.layout();
      updateResponsiveMediaLayout(slidesContainer);
      updateLayoutAudit(controls, slidesContainer);
    });
  };
}

/**
 * Re-run layout checks when Reveal state or media changes.
 */
function bindLayoutAuditEvents(
  revealInstance,
  scheduleLayoutAudit,
  slidesContainer = getPrimarySlidesContainer(),
) {
  revealInstance.on("ready", scheduleLayoutAudit);
  revealInstance.on("slidechanged", scheduleLayoutAudit);
  window.addEventListener("resize", scheduleLayoutAudit);

  const revealEl = document.querySelector("body > .reveal");
  revealEl?.addEventListener("overviewhidden", scheduleLayoutAudit);

  (slidesContainer || document).querySelectorAll("img").forEach((image) => {
    if (!image.complete) {
      image.addEventListener("load", scheduleLayoutAudit, { once: true });
      image.addEventListener("error", scheduleLayoutAudit, { once: true });
    }
  });

  if (document.fonts?.ready) {
    document.fonts.ready.then(scheduleLayoutAudit).catch(() => {});
  }
}

/**
 * Inspect slides for overflow and dense text blocks.
 */
function updateLayoutAudit(
  controls,
  slidesContainer = getPrimarySlidesContainer(),
) {
  if (!slidesContainer) {
    return;
  }

  const slides = Array.from(slidesContainer.children).filter(
    (child) => child.tagName && child.tagName.toLowerCase() === "section",
  );
  const allSlideAudits = slides.map((section, index) =>
    inspectSlide(section, index),
  );
  const issues = allSlideAudits
    .filter((result) => result.issues.length > 0 || result.warnings.length > 0)
    .sort((a, b) => {
      if (a.score !== b.score) {
        return a.score - b.score;
      }
      return b.warnings.length - a.warnings.length;
    });

  renderLayoutAudit(controls, issues, allSlideAudits);
}

function inspectSlide(section, slideIndex) {
  const shell = section.querySelector(".slide-shell") || section;
  const issues = [];
  const warnings = presentationWarningsBySlide.get(slideIndex) || [];

  const verticalOverflow = Math.ceil(shell.scrollHeight - shell.clientHeight);
  const horizontalOverflow = Math.ceil(shell.scrollWidth - shell.clientWidth);

  if (verticalOverflow > 2) {
    issues.push(
      createIssue(
        "slide-overflow-vertical",
        `Content exceeds slide height by ${verticalOverflow}px.`,
        34,
      ),
    );
  }

  if (horizontalOverflow > 2) {
    issues.push(
      createIssue(
        "slide-overflow-horizontal",
        `Content exceeds slide width by ${horizontalOverflow}px.`,
        28,
      ),
    );
  }

  issues.push(
    ...findOverflowingContainers(section, ".mermaid-frame", "Mermaid diagram"),
  );
  issues.push(...findOverflowingContainers(section, ".table-element", "Table"));
  issues.push(
    ...findOverflowingContainers(section, ".code-element pre", "Code block"),
  );
  issues.push(...findDenseTextBlocks(section, shell.clientHeight));
  issues.push(...findDenseMediaCompositions(section));

  if (issues.length > 0) {
    section.dataset.slideOverflow = "true";
  } else {
    delete section.dataset.slideOverflow;
  }

  const findings = issues.map((issue) => ({
    ...issue,
    code: issue.kind,
    severity: issue.penalty >= 28 ? "error" : "warning",
    suggestion: getLayoutSuggestion(issue.kind),
  }));
  const score = calculateFitScore(findings);
  const severity = getFitSeverity(score);
  const recommendations = buildRecommendations(findings);

  section.dataset.fitScore = String(score);
  section.dataset.fitSeverity = severity;

  return {
    slideId: section.id || `slide-${slideIndex + 1}`,
    slideIndex,
    number: section.dataset.slideNumber || "?",
    title: section.dataset.slideTitle || section.id || "Untitled slide",
    issues: findings,
    warnings,
    score,
    severity,
    overflow: findings.some((issue) => issue.code.startsWith("slide-overflow")),
    recommendations,
  };
}

function findOverflowingContainers(section, selector, label) {
  const issues = [];

  section.querySelectorAll(selector).forEach((container) => {
    const overflowY = Math.ceil(
      container.scrollHeight - container.clientHeight,
    );
    const overflowX = Math.ceil(container.scrollWidth - container.clientWidth);
    const toleranceY = getOverflowTolerance(container.clientHeight);
    const toleranceX = getOverflowTolerance(container.clientWidth);

    if (overflowY > toleranceY || overflowX > toleranceX) {
      const parts = [];
      if (overflowY > toleranceY) {
        parts.push(`${overflowY}px vertically`);
      }
      if (overflowX > toleranceX) {
        parts.push(`${overflowX}px horizontally`);
      }
      issues.push(
        createIssue(
          `${toIssueKey(label)}-overflow`,
          `${label} exceeds its frame by ${parts.join(" and ")}.`,
          18,
        ),
      );
    }
  });

  return issues;
}

function findDenseTextBlocks(section, slideHeight) {
  const issues = [];
  const blocks = section.querySelectorAll(
    ".text-element, .bullet-list, .callout-content",
  );

  blocks.forEach((block, index) => {
    const lineCount = estimateLineCount(block);
    const height = block.getBoundingClientRect().height;

    if (lineCount >= 12 || height > slideHeight * 0.45) {
      issues.push(
        createIssue(
          "dense-text",
          `Text block ${index + 1} is dense (${lineCount} lines).`,
          12,
        ),
      );
    }
  });

  return issues.slice(0, 2);
}

function findDenseMediaCompositions(section) {
  const issues = [];
  const groups = section.querySelectorAll(
    ".slide-content, .column-left, .column-right",
  );

  groups.forEach((group, index) => {
    const children = Array.from(group.children);
    const mediaBlocks = children.filter(
      (child) =>
        child.classList.contains("image-element") ||
        child.classList.contains("mermaid-element") ||
        child.classList.contains("code-element") ||
        child.classList.contains("table-element"),
    );

    if (mediaBlocks.length === 0) {
      return;
    }

    const totalHeight = children.reduce(
      (sum, child) => sum + child.getBoundingClientRect().height,
      0,
    );
    const mediaHeight = mediaBlocks.reduce(
      (sum, child) => sum + child.getBoundingClientRect().height,
      0,
    );
    const groupHeight =
      group.clientHeight || group.getBoundingClientRect().height;

    if (mediaBlocks.length >= 2 && mediaHeight > groupHeight * 0.68) {
      issues.push(
        createIssue(
          "dense-media",
          `Content area ${index + 1} is visually dense: multiple media blocks dominate the slide.`,
          24,
        ),
      );
    } else if (children.length >= 5 && totalHeight > groupHeight * 0.9) {
      issues.push(
        createIssue(
          "dense-media",
          `Content area ${index + 1} is visually dense and may read as crowded.`,
          18,
        ),
      );
    }
  });

  return issues.slice(0, 1);
}

function estimateLineCount(element) {
  const computed = window.getComputedStyle(element);
  const lineHeight = Number.parseFloat(computed.lineHeight);

  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    return 0;
  }

  return Math.round(element.getBoundingClientRect().height / lineHeight);
}

function getOverflowTolerance(size) {
  return Math.max(8, Math.round(size * 0.05));
}

function isElementLayoutMeasurable(element) {
  const section = element.closest("section");
  if (!section) {
    return false;
  }

  if (section.hidden || section.style.display === "none") {
    return false;
  }

  if (window.getComputedStyle(section).display === "none") {
    return false;
  }

  const parent = element.parentElement;
  if (!parent || parent.clientWidth === 0 || parent.clientHeight === 0) {
    return false;
  }

  return true;
}

function updateResponsiveMediaLayout(
  slidesContainer = getPrimarySlidesContainer(),
) {
  if (document.body.dataset.overviewOpen === "true" || !slidesContainer) {
    return;
  }

  slidesContainer
    .querySelectorAll(".image-element")
    .forEach(updateResponsiveImageLayout);
  slidesContainer
    .querySelectorAll(".mermaid-element, .code-element, .table-element")
    .forEach(updateResponsiveMediaBudget);
}

function updateResponsiveImageLayout(figure) {
  const frame = figure.querySelector(".image-frame");
  const img = figure.querySelector("img");

  if (
    !frame ||
    !img ||
    !img.naturalWidth ||
    !img.naturalHeight ||
    !isElementLayoutMeasurable(figure)
  ) {
    return;
  }

  const { width: availableWidth, height: availableHeight } =
    measureAvailableSpace(figure);
  const requestedWidth = parseRequestedSize(
    frame.dataset.requestedWidth,
    availableWidth,
  );
  const requestedHeight = parseRequestedSize(
    frame.dataset.requestedHeight,
    availableHeight,
  );

  let targetWidth = requestedWidth ?? img.naturalWidth;
  let targetHeight = requestedHeight ?? img.naturalHeight;

  if (requestedWidth !== null && requestedHeight === null) {
    targetHeight = img.naturalHeight * (targetWidth / img.naturalWidth);
  } else if (requestedWidth === null && requestedHeight !== null) {
    targetWidth = img.naturalWidth * (targetHeight / img.naturalHeight);
  }

  const scale = Math.min(
    1,
    availableWidth / targetWidth,
    availableHeight / targetHeight,
  );

  const displayWidth = Math.max(1, Math.round(targetWidth * scale));
  const displayHeight = Math.max(1, Math.round(targetHeight * scale));

  frame.style.width = `${displayWidth}px`;
  frame.style.height = `${displayHeight}px`;
  frame.style.setProperty("--image-frame-max-height", `${displayHeight}px`);

  img.style.width = `${displayWidth}px`;
  img.style.height = `${displayHeight}px`;
  figure.dataset.responsiveSized = "true";
}

function updateResponsiveMediaBudget(element) {
  if (!isElementLayoutMeasurable(element)) {
    return;
  }

  const target = element.classList.contains("mermaid-element")
    ? element.querySelector(".mermaid-frame")
    : element.matches(".code-element, .table-element")
      ? element
      : null;

  if (!target) {
    return;
  }

  const { height } = measureAvailableSpace(element);
  target.style.setProperty("--media-frame-max-height", `${height}px`);
  target.style.setProperty(
    "--media-svg-max-height",
    `${Math.max(160, height - 24)}px`,
  );
}

function measureAvailableSpace(element) {
  const parent = element.parentElement;

  if (!parent) {
    return { width: 0, height: 0 };
  }

  const styles = window.getComputedStyle(parent);
  const gap = Number.parseFloat(styles.rowGap || styles.gap) || 0;
  const siblings = Array.from(parent.children).filter(
    (child) => child !== element,
  );
  const occupiedHeight = siblings.reduce(
    (sum, child) =>
      sum + (child.offsetHeight || child.getBoundingClientRect().height),
    0,
  );

  return {
    width: Math.max(160, parent.clientWidth),
    height: Math.max(
      180,
      parent.clientHeight - occupiedHeight - gap * siblings.length,
    ),
  };
}

function parseRequestedSize(value, reference) {
  if (!value || value === "auto") {
    return null;
  }

  if (value.endsWith("%")) {
    const percent = Number.parseFloat(value);
    return Number.isFinite(percent) ? reference * (percent / 100) : null;
  }

  if (value.endsWith("px")) {
    const pixels = Number.parseFloat(value);
    return Number.isFinite(pixels) ? pixels : null;
  }

  const numeric = Number.parseFloat(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function renderLayoutAudit(controls, issues, allSlideAudits) {
  const { button, summary, list } = controls;

  if (issues.length === 0) {
    button.hidden = true;
    button.textContent = "Presentation Audit";
    summary.textContent = "No layout issues or author warnings detected.";
    list.innerHTML = "";
    publishPresentationAudit(allSlideAudits);
    return;
  }

  const issueCount = issues.filter((issue) => issue.issues.length > 0).length;
  const warningCount = issues.filter(
    (issue) => issue.warnings.length > 0,
  ).length;
  const worstScore =
    issueCount > 0 ? Math.min(...issues.map((issue) => issue.score)) : 100;
  button.hidden =
    presentationModeEnabled ||
    !warningsVisible ||
    presentationRole === "audience";
  button.textContent = `${issues.length} Slide${issues.length === 1 ? " Needs" : "s Need"} Review`;
  summary.textContent = buildAuditSummary(issueCount, warningCount, worstScore);

  list.innerHTML = issues
    .map(
      (issue) => `
    <div class="layout-audit-item">
      <strong>Slide ${escapeHtml(issue.number)}: ${escapeHtml(issue.title)}</strong>
      <div class="layout-audit-meta">
        <span class="layout-audit-score layout-audit-score-${issue.severity}">Fit ${issue.score}</span>
        <span class="layout-audit-severity">${escapeHtml(issue.severity)}</span>
        ${issue.warnings.length > 0 ? `<span class="layout-audit-warning-badge">${issue.warnings.length} warning${issue.warnings.length === 1 ? "" : "s"}</span>` : ""}
      </div>
      ${
        issue.recommendations.length > 0
          ? `
        <p class="layout-audit-recommendation">${escapeHtml(issue.recommendations[0])}</p>
      `
          : ""
      }
      ${
        issue.issues.length > 0
          ? `
        <p class="layout-audit-section-title">Layout findings</p>
        ${renderAuditFindings(issue.issues)}
      `
          : ""
      }
      ${
        issue.warnings.length > 0
          ? `
        <p class="layout-audit-section-title">Author warnings</p>
        ${renderAuditFindings(issue.warnings)}
      `
          : ""
      }
    </div>
  `,
    )
    .join("");

  publishPresentationAudit(allSlideAudits);
}

function buildAuditSummary(issueCount, warningCount, worstScore) {
  if (issueCount === 0) {
    return `${warningCount} slide${warningCount === 1 ? " has" : "s have"} author warnings. No blocking layout issues detected.`;
  }

  const issueText = `${issueCount} slide${issueCount === 1 ? " needs" : " need"} layout changes`;
  const warningText =
    warningCount > 0
      ? ` ${warningCount} slide${warningCount === 1 ? " has" : "s have"} author warnings.`
      : "";

  return `${issueText}.${warningText} Worst fit score: ${worstScore}/100.`;
}

function getLayoutSuggestion(code) {
  const suggestions = {
    "slide-overflow-vertical":
      "Reduce total content height or move one block to a new slide.",
    "slide-overflow-horizontal":
      "Narrow wide content, shorten long strings, or switch to a more suitable layout.",
    "mermaid-diagram-overflow":
      "Simplify the Mermaid diagram or dedicate a full slide to it.",
    "table-overflow":
      "Reduce the number of rows or columns, or summarize the table.",
    "code-block-overflow":
      "Trim the code sample or move details to an appendix slide.",
    "dense-text":
      "Shorten the copy, reduce bullets, or split the narrative across slides.",
    "dense-media":
      "Reduce one media block or give the largest visual its own slide.",
  };

  return (
    suggestions[code] ||
    "Adjust this slide so the content fits more comfortably."
  );
}

function renderAuditFindings(findings) {
  return `<ul>
    ${findings
      .map(
        (finding) => `
      <li class="layout-audit-finding">
        <span class="layout-audit-code">${escapeHtml(finding.code)}</span>
        <span class="layout-audit-message">${escapeHtml(finding.message)}</span>
        ${finding.suggestion ? `<span class="layout-audit-hint">${escapeHtml(finding.suggestion)}</span>` : ""}
      </li>
    `,
      )
      .join("")}
  </ul>`;
}

function publishPresentationValidation(result) {
  latestPresentationValidation = {
    presentationPath,
    generatedAt: new Date().toISOString(),
    valid: result.valid,
    summary: {
      errorCount: result.errors?.length || 0,
      warningCount: result.warnings.length,
    },
    errors: result.errors || [],
    warnings: result.warnings,
  };

  window.__presentationValidation = latestPresentationValidation;
  publishPresentationState();
  publishAgentReport();
}

function publishPresentationAudit(issues) {
  const summary = {
    slideCount: issues.length,
    layoutIssueCount: issues.filter((issue) => issue.issues.length > 0).length,
    warningSlideCount: issues.filter((issue) => issue.warnings.length > 0)
      .length,
    worstFitScore:
      issues.length > 0 ? Math.min(...issues.map((issue) => issue.score)) : 100,
  };

  latestPresentationAudit = {
    presentationPath,
    generatedAt: new Date().toISOString(),
    summary,
    slides: issues.map((issue) => ({
      slideId: issue.slideId,
      slideIndex: issue.slideIndex,
      slideNumber: issue.number,
      title: issue.title,
      fitScore: issue.score,
      fitSeverity: issue.severity,
      overflow: issue.overflow,
      recommendations: issue.recommendations,
      layoutFindings: issue.issues,
      authorWarnings: issue.warnings,
    })),
  };

  window.__presentationAudit = latestPresentationAudit;
  publishPresentationState();
  publishAgentReport();
  window.dispatchEvent(
    new CustomEvent("presentation-audit-updated", {
      detail: latestPresentationAudit,
    }),
  );
}

function publishAgentReport() {
  window.__presentationAgentReport = {
    presentationPath,
    role: presentationRole,
    mode: window.__presentationMode,
    validation: latestPresentationValidation,
    audit: latestPresentationAudit,
  };
}

function publishPresentationState() {
  window.__presentationMode = {
    enabled: presentationModeEnabled,
    mode: presentationModeEnabled ? "presentation" : "authoring",
    warningsVisible,
  };
}

function getInitialPresentationMode() {
  if (
    presentationRole === "audience" ||
    presentationRole === "presenter" ||
    presentationRole === "preview"
  ) {
    return true;
  }

  const mode = params.get("mode");
  if (mode === "present" || mode === "presentation") {
    return true;
  }
  if (mode === "author" || mode === "authoring") {
    return false;
  }

  return (
    window.localStorage.getItem(PRESENTATION_MODE_STORAGE_KEY) ===
    "presentation"
  );
}

function getInitialWarningsVisibility() {
  if (
    presentationRole === "audience" ||
    presentationRole === "presenter" ||
    presentationRole === "preview"
  ) {
    return false;
  }

  const warnings = params.get("warnings");
  if (warnings === "off" || warnings === "hidden") {
    return false;
  }
  if (warnings === "on" || warnings === "visible") {
    return true;
  }

  const stored = window.localStorage.getItem(WARNINGS_VISIBILITY_STORAGE_KEY);
  return stored !== "hidden";
}

function getPresentationRole() {
  const role = params.get("role");
  if (role === "audience") {
    return "audience";
  }
  if (role === "presenter") {
    return "presenter";
  }
  if (role === "preview") {
    return "preview";
  }
  return "controller";
}

function setupPresentationSync(reveal) {
  if (!window.BroadcastChannel || params.get("sync") === "off") {
    return;
  }

  const channelName = `agentic-presentation-sync:${presentationPath}`;
  presentationSyncChannel = new BroadcastChannel(channelName);

  if (presentationRole === "audience") {
    presentationSyncChannel.addEventListener("message", (event) => {
      const payload = event.data;
      if (payload?.type !== "state" || !payload.state) {
        return;
      }

      if (typeof reveal.setState === "function") {
        reveal.setState(payload.state);
        return;
      }

      reveal.slide(
        payload.state.indexh,
        payload.state.indexv,
        payload.state.indexf,
      );
    });
    return;
  }

  const broadcastState = () => {
    presentationSyncChannel.postMessage({
      type: "state",
      state: reveal.getState(),
    });
  };

  reveal.on("ready", broadcastState);
  reveal.on("slidechanged", broadcastState);
  reveal.on("fragmentshown", broadcastState);
  reveal.on("fragmenthidden", broadcastState);
  broadcastState();
}

function indexWarningsBySlide(warnings) {
  return warnings.reduce((map, warning) => {
    const match = warning.path.match(/\/presentation\/slides\/(\d+)/);
    if (!match) {
      return map;
    }

    const slideIndex = Number.parseInt(match[1], 10);
    const existing = map.get(slideIndex) || [];
    existing.push(warning);
    map.set(slideIndex, existing);
    return map;
  }, new Map());
}

function escapeHtml(text) {
  if (!text) {
    return "";
  }

  const map = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  };

  return text.replace(/[&<>"']/g, (match) => map[match]);
}

function normalizeExportMode(value) {
  if (value === "pdf" || value === "pptx" || value === "video") {
    return value;
  }

  return null;
}

// Load presentation when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeApplication);
} else {
  initializeApplication();
}

window.addEventListener("beforeunload", revokeLocalDeckObjectUrls);

function initializeApplication() {
  if (presentationPath) {
    loadAndRenderPresentation();
    return;
  }

  renderLocalDeckLauncher();
}
