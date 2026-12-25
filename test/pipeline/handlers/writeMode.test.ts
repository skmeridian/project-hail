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
  [/\bpinWriteMode\b/u, "common.ts"],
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
