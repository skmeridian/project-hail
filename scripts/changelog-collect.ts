// Folds the fragments under changelog.d/ into CHANGELOG.md.
//
//   tsx scripts/changelog-collect.ts                 fold every fragment, then delete it
//   tsx scripts/changelog-collect.ts --check         only check that every fragment is valid
//   tsx scripts/changelog-collect.ts --check --base <ref>
//                                                    also refuse a direct edit of CHANGELOG.md
//                                                    in what HEAD changes relative to <ref>
//
// This file is the IO shell: it reads and writes files and asks git for a list
// of changed paths. Every decision is in scripts/changelog/fold.ts. Git is
// spawned with an argument array, never through a shell, and paths are joined
// with node:path, so it behaves the same on Linux, macOS and Windows.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Fragment } from "./changelog/fold.js";
import {
  FRAGMENT_DIR,
  checkChangelogEdit,
  foldFragments,
  isFragmentName,
  parseFragment,
} from "./changelog/fold.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const changelogPath = join(root, "CHANGELOG.md");
const fragmentDir = join(root, FRAGMENT_DIR);

function readFragments(): Fragment[] {
  return readdirSync(fragmentDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isFragmentName(entry.name))
    .map((entry) => ({
      name: entry.name,
      text: readFileSync(join(fragmentDir, entry.name), "utf8"),
    }));
}

function fail(problems: readonly string[]): void {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
}

const args = process.argv.slice(2);
const fragments = readFragments();

if (args.includes("--check")) {
  const problems = fragments.flatMap((fragment) => parseFragment(fragment).problems);
  const baseAt = args.indexOf("--base");
  const base = baseAt === -1 ? undefined : args[baseAt + 1];
  if (baseAt !== -1 && (base === undefined || base.startsWith("-"))) {
    problems.push("--base needs a git ref");
  } else if (base !== undefined) {
    const changed = execFileSync(
      "git",
      ["-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", base, "HEAD", "--"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    problems.push(...checkChangelogEdit(changed));
  }
  if (problems.length > 0) fail(problems);
  else console.log(`changelog: ${String(fragments.length)} fragment(s) valid`);
} else if (args.length > 0) {
  fail([`unknown argument: ${args[0] ?? ""}`]);
} else {
  const result = foldFragments(readFileSync(changelogPath, "utf8"), fragments);
  if (result.problems.length > 0) {
    fail(result.problems);
  } else if (result.entries === 0) {
    console.log("changelog: no fragments to fold");
  } else {
    // The changelog is written before any fragment is deleted, so a failure in
    // between can leave an entry both folded and as a fragment (visible in the
    // diff), but never loses one.
    writeFileSync(changelogPath, result.changelog);
    for (const fragment of fragments) rmSync(join(fragmentDir, fragment.name));
    console.log(
      `changelog: folded ${String(result.entries)} entr${result.entries === 1 ? "y" : "ies"} from ${String(fragments.length)} fragment(s)`,
    );
  }
}
