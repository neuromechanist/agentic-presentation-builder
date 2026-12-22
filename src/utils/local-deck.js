import JSZip from "jszip";
import {
  DEFAULT_ARCHIVE_MAX_BYTES,
  DEFAULT_ARCHIVE_MAX_FILES,
  isLocalAssetReference,
  normalizeRelativePath,
} from "./deck-archive.js";

export { DEFAULT_ARCHIVE_MAX_BYTES, DEFAULT_ARCHIVE_MAX_FILES };

const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:/;

export function createImportedDeckFileCatalog(files, options = {}) {
  const { stripRootFolder = "auto" } = options;
  const entries = [];

  for (const fileEntry of files) {
    const file = fileEntry.file || fileEntry;
    const relativePath =
      fileEntry.relativePath || file.webkitRelativePath || file.name;
    const segments = splitNormalizedSegments(relativePath);

    if (segments.length === 0) {
      continue;
    }

    entries.push({ file, segments });
  }

  const shouldStripRoot = resolveShouldStripRoot(entries, stripRootFolder);
  const filesByPath = new Map();

  for (const { file, segments } of entries) {
    const effectiveSegments =
      shouldStripRoot && segments.length >= 2 ? segments.slice(1) : segments;
    const normalizedPath = normalizePath(effectiveSegments.join("/"));

    if (!normalizedPath) {
      continue;
    }

    filesByPath.set(normalizedPath, file);
  }

  const jsonFiles = Array.from(filesByPath.keys())
    .filter((path) => path.toLowerCase().endsWith(".json"))
    .sort((left, right) => left.localeCompare(right));

  return {
    filesByPath,
    jsonFiles,
  };
}

export async function parseDeckArchive(archiveData, options = {}) {
  const {
    maxFiles = DEFAULT_ARCHIVE_MAX_FILES,
    maxBytes = DEFAULT_ARCHIVE_MAX_BYTES,
    stripRootFolder = "auto",
  } = options;

  const input =
    archiveData && typeof archiveData.arrayBuffer === "function"
      ? await archiveData.arrayBuffer()
      : archiveData;

  const zip = await JSZip.loadAsync(input);
  const entryNames = Object.keys(zip.files);
  const fileEntries = [];

  for (const entryName of entryNames) {
    const zipEntry = zip.files[entryName];
    if (zipEntry.dir) {
      continue;
    }

    const originalName = zipEntry.unsafeOriginalName ?? entryName;
    validateArchiveEntryPath(originalName);
    validateArchiveEntryPath(entryName);

    if (
      shouldIgnoreArchiveEntry(originalName) ||
      shouldIgnoreArchiveEntry(entryName)
    ) {
      continue;
    }

    fileEntries.push({ entryName, zipEntry });
  }

  if (fileEntries.length > maxFiles) {
    throw new Error(`Archive exceeds maximum file count (${maxFiles})`);
  }

  let cumulativeBytes = 0;
  const catalogInputs = [];

  for (const { entryName, zipEntry } of fileEntries) {
    const { bytes, nextTotal } = await readArchiveEntryBytes(
      zipEntry,
      cumulativeBytes,
      maxBytes,
    );
    cumulativeBytes = nextTotal;

    const normalizedName = entryName.replaceAll("\\", "/");
    const fileName = normalizedName.split("/").pop() || normalizedName;
    const file = createArchiveFileObject(
      bytes,
      fileName,
      guessMimeType(fileName),
    );

    catalogInputs.push({
      file,
      relativePath: normalizedName,
    });
  }

  const catalog = createImportedDeckFileCatalog(catalogInputs, {
    stripRootFolder,
  });

  let manifest = null;
  let manifestEntryPath = null;
  const manifestFile = catalog.filesByPath.get("manifest.json");

  if (manifestFile) {
    const manifestText = await manifestFile.text();
    try {
      const parsed = JSON.parse(manifestText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifest = parsed;
      }
    } catch (error) {
      throw new Error(`Invalid manifest.json in archive: ${error.message}`);
    }

    if (manifest && typeof manifest.entry === "string") {
      validateArchiveEntryPath(manifest.entry);
      const normalizedEntry = normalizeRelativePath(manifest.entry);
      if (!normalizedEntry || !catalog.filesByPath.has(normalizedEntry)) {
        throw new Error(
          `Archive manifest entry not found: ${manifest.entry}`,
        );
      }
      manifestEntryPath = normalizedEntry;
    }
  }

  const jsonFiles = catalog.jsonFiles.filter((path) => path !== "manifest.json");

  let entryJsonPath = manifestEntryPath;
  if (!entryJsonPath) {
    if (jsonFiles.includes("presentation.json")) {
      entryJsonPath = "presentation.json";
    } else {
      entryJsonPath = jsonFiles[0] || null;
    }
  }

  return {
    filesByPath: catalog.filesByPath,
    jsonFiles,
    entryJsonPath,
    manifest,
  };
}

export function rewriteImportedPresentationAssetPaths(
  presentationData,
  { createObjectUrl, filesByPath, jsonRelativePath },
) {
  const clonedPresentation = structuredClone(presentationData);
  const objectUrls = [];
  const objectUrlByPath = new Map();
  const unresolvedAssets = [];

  const brandingLogo =
    clonedPresentation.presentation?.metadata?.branding?.logo;
  if (brandingLogo?.src) {
    brandingLogo.src = resolveImportedAssetReference(
      brandingLogo.src,
      jsonRelativePath,
      filesByPath,
      createObjectUrl,
      objectUrlByPath,
      objectUrls,
      unresolvedAssets,
    );
  }

  for (const slide of clonedPresentation.presentation?.slides || []) {
    slide.background = resolveImportedAssetReference(
      slide.background,
      jsonRelativePath,
      filesByPath,
      createObjectUrl,
      objectUrlByPath,
      objectUrls,
      unresolvedAssets,
      { isBackground: true },
    );

    for (const element of slide.elements || []) {
      if (element.type === "image") {
        element.src = resolveImportedAssetReference(
          element.src,
          jsonRelativePath,
          filesByPath,
          createObjectUrl,
          objectUrlByPath,
          objectUrls,
          unresolvedAssets,
        );
      }
    }
  }

  return {
    objectUrls,
    presentationData: clonedPresentation,
    unresolvedAssets,
  };
}

function resolveImportedAssetReference(
  assetPath,
  jsonRelativePath,
  filesByPath,
  createObjectUrl,
  objectUrlByPath,
  objectUrls,
  unresolvedAssets,
  { isBackground = false } = {},
) {
  if (!isLocalAssetReference(assetPath, { isBackground })) {
    return assetPath;
  }

  const resolvedPath = resolveImportedAssetPath(assetPath, jsonRelativePath);

  if (!resolvedPath) {
    unresolvedAssets.push({
      assetPath,
      resolvedPath: null,
    });
    return assetPath;
  }

  const file = filesByPath.get(resolvedPath);
  if (!file) {
    unresolvedAssets.push({
      assetPath,
      resolvedPath,
    });
    return assetPath;
  }

  let objectUrl = objectUrlByPath.get(resolvedPath);
  if (!objectUrl) {
    objectUrl = createObjectUrl(file);
    objectUrlByPath.set(resolvedPath, objectUrl);
    objectUrls.push(objectUrl);
  }

  return objectUrl;
}

function resolveImportedAssetPath(assetPath, jsonRelativePath) {
  if (typeof assetPath !== "string" || assetPath.length === 0) {
    return null;
  }

  if (assetPath.startsWith("/")) {
    return normalizeRelativePath(assetPath.slice(1));
  }

  const baseDirectory = dirname(jsonRelativePath);
  return normalizeRelativePath(joinRelativePath(baseDirectory, assetPath));
}

function resolveShouldStripRoot(entries, stripRootFolder) {
  if (stripRootFolder === true) {
    return true;
  }

  if (stripRootFolder === false) {
    return false;
  }

  if (entries.length === 0) {
    return false;
  }

  const firstRoot = entries[0].segments[0];
  return entries.every(
    ({ segments }) => segments.length >= 2 && segments[0] === firstRoot,
  );
}

function splitNormalizedSegments(path) {
  if (typeof path !== "string" || path.length === 0) {
    return [];
  }

  return path
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment && segment !== ".");
}

function validateArchiveEntryPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error(`Unsafe archive entry path: ${String(rawPath)}`);
  }

  if (rawPath.includes("\0")) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }

  const slashPath = rawPath.replaceAll("\\", "/");
  if (
    slashPath.startsWith("/") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(slashPath)
  ) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }

  const segments = slashPath.split("/");
  if (segments.includes("..")) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }
}

function shouldIgnoreArchiveEntry(rawPath) {
  const slashPath = rawPath.replaceAll("\\", "/");
  const segments = slashPath.split("/").filter(Boolean);

  if (segments.length === 0) {
    return true;
  }

  if (segments.includes("__MACOSX")) {
    return true;
  }

  const baseName = segments[segments.length - 1];
  return baseName === ".DS_Store" || baseName.startsWith("._");
}

async function readArchiveEntryBytes(entry, cumulativeBytes, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = cumulativeBytes;
    let settled = false;
    const stream = entry.internalStream("uint8array");

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (typeof stream.pause === "function") {
        stream.pause();
      }
      reject(error);
    };

    stream.on("data", (chunk) => {
      if (settled) {
        return;
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(
          new Error(
            `Archive exceeds maximum decompressed size (${maxBytes} bytes)`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    stream.on("error", fail);

    stream.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      const entryLength = total - cumulativeBytes;
      const combined = new Uint8Array(entryLength);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve({ bytes: combined, nextTotal: total });
    });

    stream.resume();
  });
}

function createArchiveFileObject(bytes, fileName, mimeType) {
  if (typeof File === "function") {
    return new File([bytes], fileName, { type: mimeType });
  }

  const copy = bytes.slice();
  return {
    name: fileName,
    size: copy.byteLength,
    type: mimeType,
    async arrayBuffer() {
      return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
    },
    async text() {
      return new TextDecoder().decode(copy);
    },
  };
}

function guessMimeType(fileName) {
  const lower = String(fileName).toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".avif")) return "image/avif";
  return "application/octet-stream";
}

function dirname(path) {
  const normalized = normalizePath(path);
  const lastSlashIndex = normalized.lastIndexOf("/");

  if (lastSlashIndex === -1) {
    return "";
  }

  return normalized.slice(0, lastSlashIndex);
}

function joinRelativePath(baseDirectory, relativePath) {
  if (!baseDirectory) {
    return relativePath;
  }

  return `${baseDirectory}/${relativePath}`;
}

function normalizePath(path) {
  return normalizeRelativePath(path);
}
