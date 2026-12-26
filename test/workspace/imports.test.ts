import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  exportsCode,
  parseLooseJson,
  readImports,
  readPageScripts,
} from "../../src/workspace/imports.js";
import { assertLinear } from "../util/growth.js";

describe("readImports", () => {
  it("reads plain and computed imports, with and without type arguments", () => {
    const { specifiers, computed, certain, complete } = readImports(`
      import a from "./a.js"; // import "./comment.js"
      const b = require<typeof a>("./b.js");
      jest.requireActual<typeof a> ( './c.js', x);
      const d = await import(\`./d/\${name}.js\`);
      new URL("./e.js", import.meta.url);
      const text = 'import "./text.js"', half = a / 2, sign = /["'/]/u;
      import.meta.glob("./f/*.js");
    `);
    assert.deepEqual([...specifiers].sort(), ["./a.js", "./b.js", "./c.js", "./e.js"]);
    assert.deepEqual(computed, [
      ["./d/", ".js"],
      ["./f/", ".js"],
    ]);
    assert.deepEqual([certain, complete], [true, true]);
  });

  it("takes a call without its end for one that goes on to the end of the text", () => {
    assert.deepEqual(readImports('import(name + "./a.js"').computed, [["./a.js"]]);
  });

  it("says so when a text is nested too deeply to be read", () => {
    assert.equal(readImports("`${".repeat(150) + "}`".repeat(150)).complete, true);
    assert.equal(readImports("`${".repeat(50_000)).complete, false);
    assert.equal(readImports(`${"import(a, ".repeat(5)}${")".repeat(5)}`).complete, true);
    assert.equal(readImports(`${"import(a, ".repeat(500)}${")".repeat(500)}`).complete, false);
  });

  it("takes time in proportion to the length", () => {
    assertLinear(readImports, [
      ...["import <", "import (", "import(", "require <", "import(x) './a' ", "import ", "from "],
      ...['\\"', "'\\", " /[", "=/", "=/[", "/*", "`", "`${", " ", "a"],
    ]);
    assertLinear((text) => readImports(`import${text}<`), [" ", "\n"]);
  });
});

describe("the other readers of a file", () => {
  it("find a call in what a module exports", () => {
    assert.equal(exportsCode("export function a() { return b<string>(c); }"), true);
    assert.equal(exportsCode("export const a = () => <div>x</div>;"), true);
    assert.equal(exportsCode("exports.a = function () { b(); };"), true);
    assert.equal(exportsCode("export function a() { if (b) return c < d; }"), false);
    assert.equal(exportsCode("export const a = { b: 1 };"), false);
  });

  it("find the scripts of a page", () => {
    const page = `<script type="module" src="/a.js"></script><SCRIPT src='./b.js'><script src="https://x.example/c.js">`;
    assert.deepEqual(readPageScripts(page).specifiers, ["./a.js", "./b.js"]);
  });

  it("read settings with comments, and refuse a text without its end", () => {
    const text = '\uFEFF{ // a\n "a": "/* b */", /* c */ "d": [1, 2, ], }';
    assert.deepEqual(parseLooseJson(text), { a: "/* b */", d: [1, 2] });
    for (const cut of ['{"a": 1} /* b', '{"a": 1} /*/', '{"a": "b', '{"a": 1} "\\']) {
      assert.equal(parseLooseJson(cut), null, cut);
    }
  });

  it("take time in proportion to the length", () => {
    assertLinear(exportsCode, ["export ", "exports function ", "exports ", "class "]);
    assertLinear(
      (text) => exportsCode(`export function a() { ${text}`),
      ["a <", "<a", "a$", "a ", " "],
    );
    assertLinear(readPageScripts, ["<script ", "<script src=", "<script src='", " src"]);
    assertLinear(parseLooseJson, ['\\"', '"\\', "/* ", "/*", ", ", "//", '"']);
  });
});
