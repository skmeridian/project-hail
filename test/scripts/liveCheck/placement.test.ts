import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

describe("live check: where it is not", () => {
  const read = (file: string): Promise<string> =>
    readFile(path.join(import.meta.dirname, "../../..", file), "utf8");

  it("is in neither the package nor the image, and no workflow runs it", async () => {
    const { files } = JSON.parse(await read("package.json")) as { files: string[] };
    assert.ok(
      !files.some((entry) => /scripts|^\.?\/?$|\*/u.test(entry)),
      "the package lists what it holds",
    );
    const build = JSON.parse(await read("tsconfig.build.json")) as { include: string[] };
    assert.deepEqual(build.include, ["src/**/*.ts"]);
    const context = (await read(".dockerignore")).split(/\r?\n/u);
    assert.ok(context.includes("*"), "nothing enters the image unless it is named");
    assert.deepEqual(
      context.filter((line) => /^\s*!.*(?:scripts|\*)/u.test(line)),
      ["!scripts/write-build-commit.mjs"],
      "of the scripts, only the one the build itself runs",
    );
    const workflows = path.join(import.meta.dirname, "../../../.github/workflows");
    for (const name of await readdir(workflows)) {
      assert.doesNotMatch(await readFile(path.join(workflows, name), "utf8"), /live-check/u);
    }
  });

  it("is under the same type check as the source", async () => {
    const { include } = JSON.parse(await read("tsconfig.json")) as { include: string[] };
    assert.ok(include.includes("scripts/**/*.ts"));
  });
});
