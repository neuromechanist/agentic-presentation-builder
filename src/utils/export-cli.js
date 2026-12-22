import { basename, dirname, extname, join, resolve } from "node:path";

const SUPPORTED_EXPORT_FORMATS = new Set([
  "pdf",
  "pptx",
  "html",
  "mp4",
  "webm",
  "zip",
  "apb",
]);

const SUPPORTED_PPTX_MODES = new Set(["native", "image"]);

export function parseExportCliArgs(argv) {
  const options = {
    chromePath: null,
    ffmpegPath: null,
    format: null,
    fps: 30,
    fragmentDuration: 1.5,
    height: null,
    help: false,
    host: "127.0.0.1",
    includeFragments: true,
    outputPath: null,
    port: 4173,
    pptxMode: "native",
    presentationPath: null,
    slideDuration: 4,
    transitionDuration: 0.4,
    waitMs: 400,
    width: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      return { ...options, help: true };
    }

    if (arg === "--format") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --format");
      }
      options.format = parseFormat(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--format=")) {
      options.format = parseFormat(arg.slice("--format=".length));
      continue;
    }

    if (arg === "--output") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --output");
      }
      options.outputPath = resolve(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--output=")) {
      options.outputPath = resolve(arg.slice("--output=".length));
      continue;
    }

    if (arg === "--chrome-path") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --chrome-path");
      }
      options.chromePath = resolve(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--chrome-path=")) {
      options.chromePath = resolve(arg.slice("--chrome-path=".length));
      continue;
    }

    if (arg === "--port") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --port");
      }
      options.port = parsePort(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--port=")) {
      options.port = parsePort(arg.slice("--port=".length));
      continue;
    }

    if (arg === "--host") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --host");
      }
      options.host = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("--host=")) {
      options.host = arg.slice("--host=".length);
      continue;
    }

    if (arg === "--wait") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --wait");
      }
      options.waitMs = parseWaitMs(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--wait=")) {
      options.waitMs = parseWaitMs(arg.slice("--wait=".length));
      continue;
    }

    if (arg === "--pptx-mode") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --pptx-mode");
      }
      options.pptxMode = parsePptxMode(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--pptx-mode=")) {
      options.pptxMode = parsePptxMode(arg.slice("--pptx-mode=".length));
      continue;
    }

    if (arg === "--fps") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --fps");
      }
      options.fps = parsePositiveNumber(value, "--fps");
      index += 1;
      continue;
    }

    if (arg.startsWith("--fps=")) {
      options.fps = parsePositiveNumber(arg.slice("--fps=".length), "--fps");
      continue;
    }

    if (arg === "--slide-duration") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --slide-duration");
      }
      options.slideDuration = parsePositiveNumber(value, "--slide-duration");
      index += 1;
      continue;
    }

    if (arg.startsWith("--slide-duration=")) {
      options.slideDuration = parsePositiveNumber(
        arg.slice("--slide-duration=".length),
        "--slide-duration",
      );
      continue;
    }

    if (arg === "--fragment-duration") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --fragment-duration");
      }
      options.fragmentDuration = parsePositiveNumber(
        value,
        "--fragment-duration",
      );
      index += 1;
      continue;
    }

    if (arg.startsWith("--fragment-duration=")) {
      options.fragmentDuration = parsePositiveNumber(
        arg.slice("--fragment-duration=".length),
        "--fragment-duration",
      );
      continue;
    }

    if (arg === "--transition-duration") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --transition-duration");
      }
      options.transitionDuration = parseNonNegativeNumber(
        value,
        "--transition-duration",
      );
      index += 1;
      continue;
    }

    if (arg.startsWith("--transition-duration=")) {
      options.transitionDuration = parseNonNegativeNumber(
        arg.slice("--transition-duration=".length),
        "--transition-duration",
      );
      continue;
    }

    if (arg === "--no-fragments") {
      options.includeFragments = false;
      continue;
    }

    if (arg === "--width") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --width");
      }
      options.width = parsePositiveInteger(value, "--width");
      index += 1;
      continue;
    }

    if (arg.startsWith("--width=")) {
      options.width = parsePositiveInteger(
        arg.slice("--width=".length),
        "--width",
      );
      continue;
    }

    if (arg === "--height") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("Missing value for --height");
      }
      options.height = parsePositiveInteger(value, "--height");
      index += 1;
      continue;
    }

    if (arg.startsWith("--height=")) {
      options.height = parsePositiveInteger(
        arg.slice("--height=".length),
        "--height",
      );
      continue;
    }

    if (arg === "--ffmpeg-path") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --ffmpeg-path");
      }
      options.ffmpegPath = resolve(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--ffmpeg-path=")) {
      const value = arg.slice("--ffmpeg-path=".length);
      if (!value) {
        throw new Error("Missing value for --ffmpeg-path");
      }
      options.ffmpegPath = resolve(value);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (options.presentationPath) {
      throw new Error("Only one presentation JSON path can be provided");
    }

    options.presentationPath = resolve(arg);
  }

  if (!options.presentationPath) {
    return options;
  }

  const format =
    options.format || inferExportFormat(options.outputPath) || "pdf";
  return {
    ...options,
    format,
    outputPath:
      options.outputPath ||
      resolveDefaultOutputPath(options.presentationPath, format),
  };
}

export function formatExportCliUsage() {
  return [
    "Usage: npm run export -- <path-to-json> [--format pdf|pptx|html|mp4|webm|zip|apb] [--output <path>] [--pptx-mode native|image]",
    "",
    "Video options (for --format mp4|webm):",
    "  --fps <n>                    Frames per second (default: 30)",
    "  --slide-duration <sec>       Seconds per slide final step (default: 4)",
    "  --fragment-duration <sec>    Seconds per fragment step (default: 1.5)",
    "  --transition-duration <sec>  Crossfade duration between slides; 0 disables (default: 0.4)",
    "  --no-fragments               Skip step-by-step fragment reveals",
    "  --width <px>                 Target video width in pixels (rounded to even)",
    "  --height <px>                Target video height in pixels (rounded to even)",
    "  --ffmpeg-path <path>         Explicit path to ffmpeg executable",
    "",
    "Examples:",
    "  npm run export -- examples/hello-world.json",
    "  npm run export -- examples/hello-world.json --format pptx",
    "  npm run export -- examples/hello-world.json --format pptx --pptx-mode image",
    "  npm run export -- examples/hello-world.json --format html",
    "  npm run export -- examples/hello-world.json --format mp4 --fps 30 --slide-duration 4",
    "  npm run export -- examples/hello-world.json --format webm --no-fragments",
    "  npm run export -- examples/hello-world.json --format zip --output dist/hello-world.zip",
    "  npm run export -- examples/hello-world.json --format apb",
    "  npm run export -- examples/hello-world.json --output dist/hello-world.html",
    "  npm run export -- examples/hello-world.json --output dist/hello-world.pdf",
    "  npm run export -- examples/hello-world.json --format pdf --chrome-path /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome",
  ].join("\n");
}

export function inferExportFormat(outputPath) {
  if (!outputPath) {
    return null;
  }

  const extension = extname(outputPath).toLowerCase().replace(/^\./, "");
  return SUPPORTED_EXPORT_FORMATS.has(extension) ? extension : null;
}

export function resolveDefaultOutputPath(presentationPath, format) {
  const sourceDirectory = dirname(resolve(presentationPath));
  const sourceName = basename(presentationPath, extname(presentationPath));
  return join(sourceDirectory, `${sourceName}.${format}`);
}

function parseFormat(value) {
  const normalized = value.toLowerCase();

  if (!SUPPORTED_EXPORT_FORMATS.has(normalized)) {
    throw new Error(`Unsupported export format: ${value}`);
  }

  return normalized;
}

function parsePort(value) {
  const port = Number.parseInt(value, 10);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }

  return port;
}

function parsePptxMode(value) {
  const normalized = value.toLowerCase();
  if (!SUPPORTED_PPTX_MODES.has(normalized)) {
    throw new Error(
      `Unsupported --pptx-mode: ${value} (expected native or image)`,
    );
  }
  return normalized;
}

function parseWaitMs(value) {
  const waitMs = Number.parseInt(value, 10);

  if (!Number.isInteger(waitMs) || waitMs < 0) {
    throw new Error(`Invalid wait time: ${value}`);
  }

  return waitMs;
}

function parsePositiveNumber(value, optionName) {
  const trimmed = String(value).trim();
  const parsed = Number(trimmed);

  if (!trimmed || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${optionName}: ${value} (expected a positive number)`,
    );
  }

  return parsed;
}

function parseNonNegativeNumber(value, optionName) {
  const trimmed = String(value).trim();
  const parsed = Number(trimmed);

  if (!trimmed || !Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `Invalid ${optionName}: ${value} (expected a non-negative number)`,
    );
  }

  return parsed;
}

function parsePositiveInteger(value, optionName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${optionName}: ${value} (expected a positive integer)`,
    );
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${optionName}: ${value} (expected a positive integer)`,
    );
  }

  return parsed;
}
