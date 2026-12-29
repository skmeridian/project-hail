#!/usr/bin/env node
/**
 * Writes dist/cli/commit.txt after tsc. The built command reads that file
 * and does not call git. A missing git, or a git that fails, writes
 * "unknown". This does not change the working tree: it only reads HEAD, and
 * it writes under dist/, which is ignored.
 *
 * The same rule as commitText in src/cli/buildVersion.ts. The script cannot
 * import the TypeScript before tsc has run, and the tests compare the two.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A full SHA-1 or SHA-256 id, or `unknown`. */
export function commitText(raw) {
  const text = String(raw ?? "")
    .trim()
    .toLowerCase();
  const changed = text.endsWith("+changed");
  const id = changed ? text.slice(0, -8) : text;
  return COMMIT.test(id) ? `${id}${changed ? "+changed" : ""}` : "unknown";
}

/** Asks git for HEAD. A failure is `unknown`, and the worktree is not written. */
export function readHead(root, run = gitHead, env = process.env) {
  try {
    const fromEnv = env.HAIL_BUILD_COMMIT;
    if (fromEnv !== undefined && fromEnv !== "") return commitText(fromEnv);
    return commitText(run(root));
  } catch {
    return "unknown";
  }
}

function gitHead(root) {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    timeout: 5000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

/** Writes the commit next to the built command. */
export function writeBuildCommit(root, run, env = process.env) {
  const dest = path.join(root, "dist", "cli", "commit.txt");
  mkdirSync(path.dirname(dest), { recursive: true });
  let value = readHead(root, run, env);
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    if (status.trim() !== "" && value !== "unknown" && !value.endsWith("+changed"))
      value += "+changed";
  } catch {
    /* Archives and deployment builds may not contain git. */
  }
  writeFileSync(dest, `${value}\n`, { encoding: "utf8" });
  return dest;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  writeBuildCommit(path.resolve(here, ".."));
}
