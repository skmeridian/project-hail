import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createResolver } from "../../src/workspace/resolve.js";
import { assertLinear } from "../util/growth.js";

const files = ["src/widget.ts", "src/lib/shape.ts", "test/widget.test.ts", "test/helpers/draw.ts"];
const FROM = "test/widget.test.ts";

describe("createResolver", () => {
  it("answers for a computed import by its written parts, in their order", () => {
    const resolver = createResolver(files, new Map());
    const draw = "test/helpers/draw.ts";
    assert.equal(resolver.mayMatch(FROM, ["./helpers/", ".js"], draw), true);
    assert.equal(resolver.mayMatch(FROM, ["./h", "p", "r", "aw"], draw), true);
    assert.equal(resolver.mayMatch(FROM, ["./helpers/", "w", "d"], draw), false);
    assert.equal(resolver.mayMatch(FROM, ["helpers/", "aw"], draw), true);
    assert.equal(resolver.mayMatch(FROM, ["elpers/", "aw"], draw), false);
    // Nothing but a separator and an extension is known.
    assert.equal(resolver.mayMatch("index.ts", ["./", ".js"], draw), false);
  });

  it("reads many written parts and a long path in proportion", () => {
    const resolver = createResolver(files, new Map());
    assertLinear(
      (text) => resolver.mayMatch(FROM, ["./", ...text.slice(0, 40), "?"], `test/${text}.ts`),
      ["a", "ab", "a/"],
    );
  });

  it("takes an import longer than any path for one that may mean any file", () => {
    const resolver = createResolver(files, new Map());
    assert.equal(
      resolver.match(FROM, `./helpers/${"../helpers/".repeat(100)}draw`, files[3] ?? ""),
      "possible",
    );
    assert.equal(resolver.match(FROM, "./helpers/draw.js", files[3] ?? ""), "sure");
  });

  it("reads a settings file once, however often it is extended", () => {
    const names = ["tsconfig.json", ...[1, 2, 3, 4, 5].map((n) => `tsconfig.${String(n)}.json`)];
    const settings = new Map(
      names.map((name, level) => [
        name,
        JSON.stringify({
          extends: Array.from({ length: 30 }, () => `./${names[level + 1] ?? "tsconfig.json"}`),
          compilerOptions: { paths: level === 5 ? { "draw/*": ["./test/helpers/*"] } : {} },
        }),
      ]),
    );
    const before = process.cpuUsage();
    const resolver = createResolver(files, settings);
    assert.equal(resolver.match(FROM, "draw/draw", "test/helpers/draw.ts"), "sure");
    const { user, system } = process.cpuUsage(before);
    assert.ok(user + system < 2_000_000, "one reading of six small files takes no seconds");
  });
});
