// Fails when the repository breaks a mechanically checkable supply-chain rule
// (AGENTS.md, "Supply chain"; docs/supply-chain.md). Run with
// `pnpm check:supply-chain` or `node scripts/check-supply-chain.mjs [root]`.
//
// It imports nothing outside Node, so CI runs it before any dependency is
// installed. This file is the IO shell; the rules are pure functions in
// supply-chain/.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { checkRepository, isRelevant } from "./supply-chain/index.mjs";

// Never part of the repository's own content: dependencies, build output,
// local toolchains and other agents' worktrees.
const SKIPPED = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".tools",
  ".claude/worktrees",
]);

function collect(root, relative = "") {
  const files = [];
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (SKIPPED.has(entry.name) || SKIPPED.has(path)) continue;
    if (entry.isDirectory()) {
      files.push(...collect(root, path));
    } else if (entry.isFile() && isRelevant(path)) {
      files.push({ path, text: readFileSync(join(root, path), "utf8") });
    }
  }
  return files;
}

const root = resolve(process.argv[2] ?? ".");
const files = collect(root);
const findings = checkRepository(files);

for (const found of findings) {
  console.error(`${found.file}:${found.line}: [${found.rule}] ${found.message}`);
}
if (findings.length > 0) {
  console.error(
    `\nsupply-chain check failed: ${findings.length} finding(s). See docs/supply-chain.md.`,
  );
  process.exit(1);
}
console.log(`supply-chain check passed (${files.length} files).`);
