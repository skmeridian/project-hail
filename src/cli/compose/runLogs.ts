import path from "node:path";

import { safeDirName } from "../../workspace/paths.js";

/**
 * The file of one agent run's log: a directory per pull request, and in it
 * names that sort by time and say the role. Pure.
 *
 * Invariant: always inside `root` and valid on every platform, whatever the
 * thread key and the role contain; two runs never share a file, because
 * `unique` differs.
 */
export function runLogPath(
  root: string,
  run: { readonly threadKey: string; readonly role: string },
  startedAt: Date,
  unique: string,
): string {
  const time = startedAt.toISOString().slice(0, 19).replaceAll(":", "");
  const role = run.role
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "_")
    .slice(0, 24);
  const name = `${time}-${role}-${unique.slice(0, 8)}.log`;
  return path.join(root, safeDirName("pr", run.threadKey), name);
}
