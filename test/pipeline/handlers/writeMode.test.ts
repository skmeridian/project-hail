import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

// A handler that asks for the write mode a second time can act half in one mode and half in the
// other: it could hold a push back and then announce it for real. So the mode is read once, in
// `scopeOf`, and pinned; everything else takes it from the scope.

const HANDLERS = fileURLToPath(new URL("../../../src/pipeline/handlers", import.meta.url));

/** Ways to learn the mode, or to get a host that is not pinned, and the one file that may use each. */
const RESERVED: readonly (readonly [RegExp, string])[] = [
  [/\bwriteModeOf\b/u, ""],
  [/\bassertWritable\b/u, ""],
  [/\bsendWhenLive\b/u, ""],
  [/\bpinWriteMode\b/u, ""],
  [/\bwriteModeNow\b/u, ""],
  [/\bpinWriteModeNow\b/u, "common.ts"],
  [/\bforges\s*\.\s*get\b/u, "common.ts"],
  [/\bonceWhenLive\b/u, "effect.ts"],
];

/** The code of a file without its comments, which may name these functions. */
function codeOf(file: string): string {
  const text = readFileSync(join(HANDLERS, file), "utf8");
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

it("a handler learns the write mode from its scope and nowhere else", () => {
  const files = readdirSync(HANDLERS).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length > 20);
  const found: string[] = [];
  for (const file of files) {
    const code = codeOf(file);
    for (const [name, owner] of RESERVED) {
      if (file !== owner && name.test(code)) found.push(`${file}: ${name.source}`);
    }
  }
  assert.deepEqual(found, [], "use scope.writes, scope.host and assertSameMode(scope)");
  for (const [name, owner] of RESERVED) {
    if (owner !== "")
      assert.match(codeOf(owner), name, `${owner} no longer uses it: update the list`);
  }
});

/** Stores that ask for the mode themselves when a call starts, and flag the row by the answer. */
const FLAGGED_BY_STORE =
  /\b(?:steps\s*\.\s*spend|verdicts\s*\.\s*record|limitGrants\s*\.\s*grant|optIns\s*\.\s*open)\(/gu;

it("a store that flags its rows itself is called in the breath that checked the mode", () => {
  let calls = 0;
  for (const file of readdirSync(HANDLERS).filter((name) => name.endsWith(".ts"))) {
    const code = codeOf(file);
    for (const call of code.matchAll(FLAGGED_BY_STORE)) {
      calls += 1;
      const before = code.slice(0, call.index);
      const since = before.slice(before.lastIndexOf("assertSameMode("));
      const at = `${file}: ${call[0]}`;
      assert.ok(before.includes("assertSameMode("), `${at} has no assertSameMode(scope) before it`);
      // The one `await` allowed is the call's own; after another one the mode may have changed.
      assert.ok((since.match(/\bawait\b/gu)?.length ?? 0) <= 1, `${at}: check right before it`);
      assert.ok(
        !/\n(?:export )?(?:async )?function\b/u.test(since),
        `${at}: check in its function`,
      );
    }
  }
  assert.ok(calls >= 4, `only ${String(calls)} calls were found`);
});

/** The arguments of the call whose opening bracket ends at `from`. */
function argumentsAt(code: string, from: number): string {
  let depth = 1;
  let end = from;
  while (depth > 0 && end < code.length) {
    if (code[end] === "(") depth += 1;
    if (code[end] === ")") depth -= 1;
    end += 1;
  }
  return code.slice(from, end - 1);
}

it("a store that flags its rows itself is told the mode the job is pinned to", () => {
  const writes = new RegExp(`${FLAGGED_BY_STORE.source}|\\bruns\\s*\\.\\s*start\\(`, "gu");
  let calls = 0;
  for (const file of readdirSync(HANDLERS).filter((name) => name.endsWith(".ts"))) {
    const code = codeOf(file);
    for (const call of code.matchAll(writes)) {
      calls += 1;
      const given = argumentsAt(code, call.index + call[0].length);
      assert.match(given, /,\s*[\w.]+\.writes,?\s*$/u, `${file}: ${call[0]} is not given it`);
    }
  }
  assert.ok(calls >= 11, `only ${String(calls)} calls were found`);
});
