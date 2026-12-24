// Scans this repository for committed secrets, using Hail's own scanner.
//
//   tsx scripts/scan-secrets.ts --all            every tracked file
//   tsx scripts/scan-secrets.ts --base <ref>     only what HEAD adds relative to <ref>
//
// This file is the IO shell: it reads from git and the working tree. All
// decisions are in src/security. Git is spawned with argument arrays, never
// through a shell, so it behaves the same on Linux, macOS and Windows.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import type { ScanSource } from "../src/security/scanCommand.js";
import { runSecretScan } from "../src/security/scanCommand.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GIT_OUTPUT = 512 * 1024 * 1024;

function git(args: readonly string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const source: ScanSource = {
  diffAgainst: (base) =>
    git(["diff", "--no-ext-diff", "--no-color", "--unified=0", `${base}...HEAD`, "--"]),
  // A path appears once per index stage during a merge, so duplicates are dropped.
  trackedFiles: () => [
    ...new Set(
      git(["ls-files", "-z"])
        .split("\0")
        .filter((path) => path !== ""),
    ),
  ],
  readWorkingFile: (path) => {
    try {
      const bytes = readFileSync(path);
      // Binary and very large files are skipped; a text secret is not expected there.
      if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) return null;
      return bytes.toString("utf8");
    } catch {
      return null;
    }
  },
  readFileAt: (ref, path) => {
    try {
      git(["cat-file", "-e", `${ref}:${path}`]);
    } catch {
      return null;
    }
    return git(["show", `${ref}:${path}`]);
  },
};

const result = runSecretScan(process.argv.slice(2), source);
for (const line of result.output) console.log(line);
process.exitCode = result.exitCode;
