import JSZip from "jszip";

export const DEFAULT_ARCHIVE_MAX_FILES = 500;
export const DEFAULT_ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;

const CSS_BACKGROUND_FUNCTION_PATTERN =
  /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklch|oklab|color|color-mix|var|linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient)\s*\(/i;

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const PROTOCOL_PATTERN = /^([a-zA-Z][a-zA-Z\d+.-]*):/;

export async function createDeckArchiveBuffer({
  presentationData,
  filesByPath = new Map(),
  jsonRelativePath = "presentation.json",
  createdAt = new Date().toISOString(),
} = {}) {
  if (!presentationData || typeof presentationData !== "object") {
    throw new Error("presentationData must be an object");
  }

  const clonedPresentation = structuredClone(presentationData);
  const zip = new JSZip();
  const usedNamesLower = new Set();
  const archivePathByResolvedKey = new Map();
  const archivePathByFileRef = new Map();
  const packedAssets = [];
  const missingAssets = [];
  const missingSeen = new Set();
  let totalUncompressedBytes = 0;

  const rewriteRef = async (rawValue, { isBackground = false } = {}) => {
    if (!isLocalAssetReference(rawValue, { isBackground })) {
      return rawValue;
    }

    const match = lookupAssetFile(rawValue, jsonRelativePath, filesByPath);
    if (!match) {
      const resolvedPath = resolveArchiveLookupPath(rawValue, jsonRelativePath);
      const dedupeKey = `${rawValue}\0${resolvedPath}`;
      if (!missingSeen.has(dedupeKey)) {
        missingSeen.add(dedupeKey);
        missingAssets.push({
          assetPath: rawValue,
          resolvedPath,
        });
      }
      return rawValue;
    }

    const { fileRef, key } = match;
    const existingByRef = archivePathByFileRef.get(fileRef);
    if (existingByRef) {
      return `./${existingByRef}`;
    }

    const existingByKey = archivePathByResolvedKey.get(key);
    if (existingByKey) {
      return `./${existingByKey}`;
    }

    const uniqueName = allocateUniqueAssetName(
      key || rawValue,
      usedNamesLower,
    );
    const archivePath = `assets/${uniqueName}`;
    const bytes = await toUint8Array(fileRef);

    zip.file(archivePath, bytes, { binary: true });
    totalUncompressedBytes += bytes.byteLength;
    archivePathByFileRef.set(fileRef, archivePath);
    archivePathByResolvedKey.set(key, archivePath);
    packedAssets.push(archivePath);

    return `./${archivePath}`;
  };

  const brandingLogo =
    clonedPresentation.presentation?.metadata?.branding?.logo;
  if (brandingLogo?.src) {
    brandingLogo.src = await rewriteRef(brandingLogo.src);
  }

  for (const slide of clonedPresentation.presentation?.slides || []) {
    if (slide.background) {
      slide.background = await rewriteRef(slide.background, {
        isBackground: true,
      });
    }

    for (const element of slide.elements || []) {
      if (element.type === "image" && element.src) {
        element.src = await rewriteRef(element.src);
      }
    }
  }

  const title =
    clonedPresentation.presentation?.metadata?.title || "Untitled Presentation";

  const manifest = {
    schemaVersion: 1,
    entry: "presentation.json",
    title,
    createdAt,
    assets: packedAssets,
  };

  const manifestJson = JSON.stringify(manifest, null, 2);
  const presentationJson = JSON.stringify(clonedPresentation, null, 2);
  const encoder = new TextEncoder();
  totalUncompressedBytes +=
    encoder.encode(manifestJson).byteLength +
    encoder.encode(presentationJson).byteLength;

  zip.file("manifest.json", manifestJson);
  zip.file("presentation.json", presentationJson);

  const buffer = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  return {
    buffer,
    manifest,
    assetCount: packedAssets.length,
    fileCount: packedAssets.length + 2,
    totalUncompressedBytes,
    missingAssets,
  };
}

export function isLocalAssetReference(value, { isBackground = false } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }

  const trimmed = value.trim();

  if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return false;
  }

  if (trimmed.startsWith("file://")) {
    return true;
  }

  if (WINDOWS_DRIVE_PATTERN.test(trimmed)) {
    return true;
  }

  const protocolMatch = trimmed.match(PROTOCOL_PATTERN);
  if (protocolMatch) {
    return false;
  }

  if (isBackground) {
    if (CSS_BACKGROUND_FUNCTION_PATTERN.test(trimmed)) {
      return false;
    }

    // Bare CSS color keywords like "white" or "transparent" have no slash or dot.
    if (
      !trimmed.includes("/") &&
      !trimmed.includes("\\") &&
      !trimmed.includes(".")
    ) {
      return false;
    }
  }

  return true;
}

function lookupAssetFile(rawValue, jsonRelativePath, filesByPath) {
  if (!filesByPath || typeof filesByPath.has !== "function") {
    return null;
  }

  if (filesByPath.has(rawValue)) {
    return {
      key: rawValue,
      fileRef: filesByPath.get(rawValue),
    };
  }

  const resolvedKey = resolveArchiveLookupPath(rawValue, jsonRelativePath);
  if (resolvedKey && filesByPath.has(resolvedKey)) {
    return {
      key: resolvedKey,
      fileRef: filesByPath.get(resolvedKey),
    };
  }

  return null;
}

function resolveArchiveLookupPath(assetPath, jsonRelativePath) {
  if (
    assetPath.startsWith("file://") ||
    WINDOWS_DRIVE_PATTERN.test(assetPath)
  ) {
    return assetPath;
  }

  if (assetPath.startsWith("/")) {
    return normalizeRelativePath(assetPath.slice(1));
  }

  const baseDirectory = getDirname(jsonRelativePath || "presentation.json");
  const combined = baseDirectory ? `${baseDirectory}/${assetPath}` : assetPath;
  return normalizeRelativePath(combined);
}

function getDirname(pathValue) {
  const normalized = normalizeRelativePath(pathValue);
  if (!normalized) {
    return "";
  }
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) {
    return "";
  }
  return normalized.slice(0, lastSlash);
}

export function normalizeRelativePath(pathValue) {
  const segments = String(pathValue).replaceAll("\\", "/").split("/");
  const output = [];

  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (output.length === 0) {
        return null;
      }
      output.pop();
      continue;
    }
    output.push(segment);
  }

  return output.join("/");
}

function allocateUniqueAssetName(sourcePath, usedNamesLower) {
  const sanitized = sanitizeAssetFilename(sourcePath);
  const dotIndex = sanitized.lastIndexOf(".");
  const hasExtension = dotIndex > 0 && dotIndex < sanitized.length - 1;
  const stem = hasExtension ? sanitized.slice(0, dotIndex) : sanitized;
  const ext = hasExtension ? sanitized.slice(dotIndex) : "";

  let candidate = sanitized;
  let counter = 2;

  while (usedNamesLower.has(candidate.toLowerCase())) {
    candidate = `${stem}-${counter}${ext}`;
    counter += 1;
  }

  usedNamesLower.add(candidate.toLowerCase());
  return candidate;
}

function sanitizeAssetFilename(sourcePath) {
  const withoutQuery = String(sourcePath).split("?")[0].split("#")[0];
  const segments = withoutQuery.replaceAll("\\", "/").split("/").filter(Boolean);
  let baseName = segments.length > 0 ? segments[segments.length - 1] : "asset";

  try {
    baseName = decodeURIComponent(baseName);
  } catch {
    // Keep original basename if not valid URI encoding.
  }

  const cleaned = baseName
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/-+$/, "");

  return cleaned || "asset";
}

async function toUint8Array(fileRef) {
  if (fileRef instanceof Uint8Array) {
    return fileRef;
  }

  if (fileRef instanceof ArrayBuffer) {
    return new Uint8Array(fileRef);
  }

  if (ArrayBuffer.isView(fileRef)) {
    return new Uint8Array(
      fileRef.buffer,
      fileRef.byteOffset,
      fileRef.byteLength,
    );
  }

  if (fileRef && typeof fileRef.arrayBuffer === "function") {
    const buffer = await fileRef.arrayBuffer();
    return new Uint8Array(buffer);
  }

  throw new TypeError("Unsupported asset binary type in filesByPath");
}
