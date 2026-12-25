import path from "node:path";

import { ToolError } from "./toolHost.js";

/** A requested path, checked and resolved against the workspace root. */
export interface WorkspacePath {
  /** Absolute path on this host. */
  readonly absolute: string;
  /** Path segments below the root; empty for the root itself. */
  readonly segments: readonly string[];
  /** Workspace-relative with forward slashes; `.` for the root. */
  readonly relative: string;
}

/**
 * True for a path segment that names version-control metadata, including the
 * spellings a case-insensitive or Windows file system treats as the same
 * directory: any letter case, trailing dots or spaces, and the short name.
 * Writing there (hooks, configuration) would run code on the host, and
 * reading there can expose a remote's stored credential.
 */
export function isVcsSegment(segment: string): boolean {
  const folded = segment.toLowerCase().replace(/[. ]+$/u, "");
  return folded === ".git" || folded === "git~1";
}

/**
 * Directory names that hold installed dependencies rather than the
 * repository's own source. Package managers fill them with hard links and
 * links into a store shared by every checkout on the host, so a write there
 * can change files far outside this workspace.
 */
export const DEPENDENCY_STORE_DIRS: readonly string[] = [
  "node_modules",
  ".pnpm-store",
  ".pnpm",
  ".yarn",
  "bower_components",
  "jspm_packages",
  ".venv",
  "venv",
  "site-packages",
  ".bundle",
  ".gradle",
  ".m2",
  ".cargo",
];

/**
 * True for a path segment that names a dependency store, in any spelling a
 * case-insensitive or Windows file system treats as the same directory.
 * `extra` adds configured names.
 */
export function isDependencyStoreSegment(segment: string, extra: readonly string[] = []): boolean {
  const folded = segment.toLowerCase().replace(/[. ]+$/u, "");
  return [...DEPENDENCY_STORE_DIRS, ...extra].some((name) => name.toLowerCase() === folded);
}

/**
 * Checks a model-supplied path lexically and resolves it against the root.
 * Pure: it touches no file system, so it cannot be raced, and it applies the
 * same rules on every operating system (a backslash is a separator and a
 * drive letter is absolute even when the host is not Windows).
 *
 * It rejects: a non-string or empty value, a NUL character, an absolute path
 * in either style, a `..` that climbs above the root, a segment containing a
 * colon (drive letters and alternate data streams), and any segment that
 * names version-control metadata.
 *
 * Symbolic links are a separate, later check against the real file system.
 */
export function resolveWorkspacePath(root: string, requested: unknown): WorkspacePath {
  if (typeof requested !== "string" || requested.trim() === "") {
    throw new ToolError("invalid-input", "path must be a non-empty string");
  }
  if (requested.includes("\0")) {
    throw new ToolError("invalid-input", "path must not contain a NUL character");
  }
  if (path.posix.isAbsolute(requested) || path.win32.isAbsolute(requested)) {
    throw new ToolError(
      "outside-workspace",
      "path must be relative to the repository root, not absolute",
    );
  }
  const segments: string[] = [];
  for (const part of requested.split(/[\\/]+/u)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) {
        throw new ToolError("outside-workspace", "path must stay inside the repository");
      }
      segments.pop();
      continue;
    }
    if (part.includes(":")) {
      throw new ToolError("outside-workspace", "path segments must not contain a colon");
    }
    segments.push(part);
  }
  if (segments.some(isVcsSegment)) {
    throw new ToolError("forbidden-path", "version-control metadata is not accessible");
  }
  return {
    absolute: path.join(root, ...segments),
    segments,
    relative: segments.length === 0 ? "." : segments.join("/"),
  };
}

/**
 * True when `candidate` is `root` or lies below it. Both must already be
 * real paths (symbolic links resolved). Comparison ignores letter case on
 * Windows, where the file system does.
 */
export function isInside(root: string, candidate: string, platform = process.platform): boolean {
  const flavour = platform === "win32" ? path.win32 : path.posix;
  const fold = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const relative = flavour.relative(fold(root), fold(candidate));
  return (
    relative === "" ||
    (!relative.startsWith("..") && !flavour.isAbsolute(relative) && !relative.includes(":"))
  );
}
