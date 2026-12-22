import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePresentation } from "../validator/index.js";
import {
  DEFAULT_ARCHIVE_MAX_BYTES,
  DEFAULT_ARCHIVE_MAX_FILES,
  createDeckArchiveBuffer,
  isLocalAssetReference,
} from "../utils/deck-archive.js";

export async function packPresentation({ presentationPath, outputPath } = {}) {
  if (!presentationPath) {
    throw new Error("Missing presentation JSON path");
  }

  const resolvedPresentationPath = resolve(presentationPath);
  const fileContent = readFileSync(resolvedPresentationPath, "utf-8");
  const presentationData = JSON.parse(fileContent);
  const validationResult = validatePresentation(presentationData);

  if (!validationResult.valid) {
    const error = new Error(
      `Presentation validation failed for ${resolvedPresentationPath}`,
    );
    error.validationResult = validationResult;
    error.presentationPath = resolvedPresentationPath;
    throw error;
  }

  const baseDir = dirname(resolvedPresentationPath);
  const defaultOutputName = `${basename(resolvedPresentationPath, extname(resolvedPresentationPath))}.apb`;
  const resolvedOutputPath = outputPath
    ? resolve(outputPath)
    : resolve(baseDir, defaultOutputName);

  if (resolvedOutputPath === resolvedPresentationPath) {
    throw new Error(
      `Output path cannot overwrite the presentation JSON: ${resolvedOutputPath}`,
    );
  }

  const outputExt = extname(resolvedOutputPath).toLowerCase();
  if (outputExt !== ".apb" && outputExt !== ".zip") {
    throw new Error(
      `Output path must end with .apb or .zip: ${resolvedOutputPath}`,
    );
  }

  const assetRefs = collectAssetReferences(presentationData);
  const filesByPath = new Map();
  const bytesByAbsPath = new Map();

  for (const { assetPath, isBackground } of assetRefs) {
    if (!isLocalAssetReference(assetPath, { isBackground })) {
      continue;
    }

    const resolvedAssetPath = resolveLocalAssetOnDisk(assetPath, baseDir);
    if (!resolvedAssetPath) {
      continue;
    }

    let bytes = bytesByAbsPath.get(resolvedAssetPath);
    if (!bytes) {
      const fileBuffer = readFileSync(resolvedAssetPath);
      bytes = new Uint8Array(
        fileBuffer.buffer,
        fileBuffer.byteOffset,
        fileBuffer.byteLength,
      );
      bytesByAbsPath.set(resolvedAssetPath, bytes);
    }

    filesByPath.set(assetPath, bytes);
  }

  if (bytesByAbsPath.has(resolvedOutputPath)) {
    throw new Error(
      `Output path cannot overwrite a packed asset: ${resolvedOutputPath}`,
    );
  }

  const {
    buffer,
    manifest,
    assetCount,
    fileCount,
    totalUncompressedBytes,
    missingAssets,
  } = await createDeckArchiveBuffer({
    presentationData,
    filesByPath,
    jsonRelativePath: "presentation.json",
  });

  if (fileCount > DEFAULT_ARCHIVE_MAX_FILES) {
    console.warn(
      `Warning: archive contains ${fileCount} files, exceeding default import limit (${DEFAULT_ARCHIVE_MAX_FILES}).`,
    );
  }

  if (totalUncompressedBytes > DEFAULT_ARCHIVE_MAX_BYTES) {
    console.warn(
      `Warning: archive uncompressed size (${totalUncompressedBytes} bytes) exceeds default import limit (${DEFAULT_ARCHIVE_MAX_BYTES} bytes).`,
    );
  }

  for (const missing of missingAssets) {
    console.warn(
      `Warning: missing local asset "${missing.assetPath}" (resolved: ${missing.resolvedPath})`,
    );
  }

  mkdirSync(dirname(resolvedOutputPath), { recursive: true });
  writeFileSync(resolvedOutputPath, buffer);

  return {
    outputPath: resolvedOutputPath,
    assetCount,
    fileCount,
    totalUncompressedBytes,
    missingAssets,
    manifest,
    validationResult,
  };
}

function collectAssetReferences(presentationData) {
  const refs = [];
  const brandingLogo =
    presentationData.presentation?.metadata?.branding?.logo;

  if (brandingLogo?.src) {
    refs.push({ assetPath: brandingLogo.src, isBackground: false });
  }

  for (const slide of presentationData.presentation?.slides || []) {
    if (slide.background) {
      refs.push({ assetPath: slide.background, isBackground: true });
    }

    for (const element of slide.elements || []) {
      if (element.type === "image" && element.src) {
        refs.push({ assetPath: element.src, isBackground: false });
      }
    }
  }

  return refs;
}

function resolveLocalAssetOnDisk(assetPath, baseDir) {
  if (assetPath.startsWith("file://")) {
    try {
      const filePath = resolve(fileURLToPath(assetPath));
      return isExistingFile(filePath) ? filePath : null;
    } catch {
      return null;
    }
  }

  if (assetPath.startsWith("/")) {
    if (isAbsolute(assetPath) && isExistingFile(assetPath)) {
      return resolve(assetPath);
    }

    const trimmed = assetPath.replace(/^\/+/, "");
    const candidates = [
      resolve(baseDir, trimmed),
      resolve(baseDir, "..", trimmed),
      resolve(process.cwd(), trimmed),
    ];

    for (const candidate of candidates) {
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  const candidate = resolve(baseDir, assetPath);
  return isExistingFile(candidate) ? candidate : null;
}

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}
