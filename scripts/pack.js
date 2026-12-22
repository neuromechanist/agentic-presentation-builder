#!/usr/bin/env node

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packPresentation } from "../src/export/pack.js";

export async function main(argv = process.argv.slice(2)) {
  let args;

  try {
    args = parsePackCliArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error("");
    console.error(formatPackCliUsage());
    process.exit(1);
  }

  if (args.help) {
    console.log(formatPackCliUsage());
    return;
  }

  if (!args.presentationPath) {
    console.error("Missing presentation JSON path.");
    console.error("");
    console.error(formatPackCliUsage());
    process.exit(1);
  }

  let result;

  try {
    result = await packPresentation({
      presentationPath: args.presentationPath,
      outputPath: args.outputPath,
    });
  } catch (error) {
    if (error.validationResult) {
      console.error(`${error.message}\n`);
      printErrors(error.validationResult.errors);
      printWarnings(error.validationResult.warnings);
      process.exit(1);
    }

    throw error;
  }

  const assetLabel = result.assetCount === 1 ? "asset" : "assets";
  console.log(
    `Packed archive: ${result.outputPath} (${result.assetCount} ${assetLabel})`,
  );

  if (result.missingAssets.length > 0) {
    console.warn(
      `Warning: ${result.missingAssets.length} local asset(s) could not be found and were left unbundled.`,
    );
  }
}

export function parsePackCliArgs(argv) {
  const options = {
    outputPath: null,
    presentationPath: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      return { ...options, help: true };
    }

    if (arg === "--output" || arg === "-o") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(`Missing value for ${arg}`);
      }
      options.outputPath = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("--output=")) {
      const value = arg.slice("--output=".length);
      if (!value) {
        throw new Error("Missing value for --output");
      }
      options.outputPath = value;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (options.presentationPath) {
      throw new Error("Only one presentation JSON path can be provided");
    }

    options.presentationPath = arg;
  }

  return {
    ...options,
    help: false,
  };
}

export function formatPackCliUsage() {
  return [
    "Usage: apb pack <deck.json> [--output <path.apb|path.zip>]",
    "       npm run pack:deck -- <deck.json> [--output <path.apb|path.zip>]",
    "",
    "Options:",
    "  -o, --output <path>   Output .apb or .zip path (defaults to <deck>.apb beside JSON)",
    "  -h, --help            Show this help message",
  ].join("\n");
}

function printErrors(errors) {
  errors.forEach((error, index) => {
    const path = error.path || "root";

    console.error(`${index + 1}. Path: ${path}`);
    console.error(`   Code: ${error.code}`);
    console.error(`   Error: ${error.message}`);
    console.error(`   Suggestion: ${error.suggestion}\n`);
  });
}

function printWarnings(warnings) {
  if (warnings.length === 0) {
    return;
  }

  console.log(`Warnings (${warnings.length}):\n`);

  warnings.forEach((warning, index) => {
    console.log(`${index + 1}. Slide: ${warning.slideTitle}`);
    console.log(`   Path: ${warning.path}`);
    console.log(`   Code: ${warning.code}`);
    console.log(`   Warning: ${warning.message}`);
    console.log(`   Suggestion: ${warning.suggestion}\n`);
  });
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
}
