/**
 * Secret files named by the configuration. The path is for the stat only;
 * a check names the setting.
 */
import { lstat } from "node:fs/promises";

import { parseSecretRef } from "../config/schema/primitives.js";
import { secretFilePath } from "../secrets/providers/file.js";
import { classifyStat } from "./doctor.js";
import type { SecretStat } from "./doctor.js";

/** One `file:` reference. `path` is null when it is not absolute. */
export interface FileSecret {
  readonly setting: string;
  readonly path: string | null;
}

/** Every `file:` reference in a configuration, in walk order. */
export function fileSecrets(root: unknown): FileSecret[] {
  const found: FileSecret[] = [];
  const visit = (value: unknown, at: string): void => {
    if (typeof value === "string") {
      const ref = parseSecretRef(value);
      if (ref?.source !== "file") return;
      found.push({ setting: at, path: secretFilePath(ref.path) });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        visit(item, `${at}.${String(index)}`);
      });
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        visit(inner, at === "" ? key : `${at}.${key}`);
      }
    }
  };
  visit(root, "");
  return found;
}

/** What the path is, by lstat. A link is not followed. A missing path is `relative`. */
export async function inspectFile(target: string | null): Promise<SecretStat> {
  if (target === null) return "relative";
  try {
    return classifyStat(await lstat(target));
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}
