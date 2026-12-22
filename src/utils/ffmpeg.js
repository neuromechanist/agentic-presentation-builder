import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Candidate paths for an FFmpeg executable, in priority order.
 */
export const DEFAULT_FFMPEG_PATHS = [
  process.env.FFMPEG_PATH,
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/usr/bin/ffmpeg",
].filter(Boolean);

const MISSING_FFMPEG_HINT =
  "Pass --ffmpeg-path <path>, set FFMPEG_PATH, or install FFmpeg (e.g., `brew install ffmpeg` on macOS or `apt-get install ffmpeg` on Linux).";

/**
 * Resolve an FFmpeg executable. Honors an explicit path when given,
 * otherwise checks FFMPEG_PATH, default system locations, and PATH.
 * @param {string|null|undefined} explicitPath
 * @returns {string}
 */
export function resolveFfmpegExecutablePath(explicitPath) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(
        `FFmpeg executable not found at ${explicitPath}. ${MISSING_FFMPEG_HINT}`,
      );
    }
    return explicitPath;
  }

  const envPath = process.env.FFMPEG_PATH;
  if (envPath) {
    if (!existsSync(envPath)) {
      throw new Error(
        `FFmpeg executable configured via FFMPEG_PATH was not found at ${envPath}. ${MISSING_FFMPEG_HINT}`,
      );
    }
    return envPath;
  }

  for (const candidate of DEFAULT_FFMPEG_PATHS) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }

  const pathMatch = findFfmpegOnPath();
  if (pathMatch) {
    return pathMatch;
  }

  throw new Error(`Could not find an FFmpeg executable. ${MISSING_FFMPEG_HINT}`);
}

function findFfmpegOnPath() {
  const lookupCommand = process.platform === "win32" ? "where" : "which";
  const lookup = spawnSync(lookupCommand, ["ffmpeg"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });

  if (!lookup.error && lookup.status === 0 && lookup.stdout) {
    const firstMatch = lookup.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (firstMatch && existsSync(firstMatch)) {
      return firstMatch;
    }
  }

  const versionProbe = spawnSync("ffmpeg", ["-version"], {
    stdio: "ignore",
  });
  if (!versionProbe.error && versionProbe.status === 0) {
    return "ffmpeg";
  }

  return null;
}
