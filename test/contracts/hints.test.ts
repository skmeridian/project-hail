import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { HINT_FIELDS } from "../../src/forge/types.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/**
 * Files that may read a hint field of a job or event payload, each with the
 * reason it is safe. Adding a file here is a review decision: the read must
 * only ever make Hail do LESS.
 */
const ALLOWED: ReadonlyMap<string, string> = new Map([
  ["core/selfEvents.ts", "ignores events the bot caused; a forged author can only skip work"],
  [
    "pipeline/handlers/common.ts",
    "an event that names no author wakes no parked thread; a missing author can only skip work",
  ],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** `payload.author`, `payload?.body`, `payload["author"]` and the like. */
const HINT_READ = new RegExp(
  String.raw`\bpayload\s*(?:\?\.|\.)\s*(?:${HINT_FIELDS.join("|")})\b|\bpayload\s*(?:\?\.)?\[\s*["'\x60](?:${HINT_FIELDS.join("|")})["'\x60]\s*\]`,
  "u",
);

describe("webhook payload hints", () => {
  it("names the author and the body as hints", () => {
    assert.deepEqual([...HINT_FIELDS], ["author", "authorId", "body"]);
  });

  it("recognises the ways a hint can be read", () => {
    for (const line of [
      "const a = job.payload.author;",
      "if (event.payload?.body) {}",
      'const b = job.payload["body"];',
      "const c = claimed.job.payload?.['author'];",
      'const d = job.payload["authorId"];',
    ]) {
      assert.match(line, HINT_READ, line);
    }
    for (const line of [
      "const n = job.payload.pr;",
      "comment.author.login",
      "payload.authorised",
    ]) {
      assert.doesNotMatch(line, HINT_READ, line);
    }
  });

  it("is not read as a fact outside the forge adapters that produce it", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const name = relative(SRC, file).split(sep).join("/");
      // Adapters build the payload; everything else only consumes it.
      if (name.startsWith("forge/") || ALLOWED.has(name)) continue;
      const lines = readFileSync(file, "utf8").split(/\r?\n/u);
      lines.forEach((line, at) => {
        if (HINT_READ.test(line)) offenders.push(`${name}:${String(at + 1)}`);
      });
    }
    assert.deepEqual(
      offenders,
      [],
      "a payload author or body is a hint: re-read the comment, review or pull request by id",
    );
  });

  it("keeps the allow-list honest", () => {
    for (const name of ALLOWED.keys()) {
      const text = readFileSync(join(SRC, ...name.split("/")), "utf8");
      assert.match(text, HINT_READ, `${name} no longer reads a hint; remove it from the list`);
    }
  });
});
