import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { addsOnlyTests, filesOfTestScripts, importsOf } from "../../src/workspace/testChanges.js";

const FILE = "test/widget.test.ts";
const OLD = `import { widget } from "../src/widget.js";

// it's a comment with an apostrophe and a {
describe("widget", () => {
  beforeEach(() => {
    reset(/[/"]\\{/u, \`a \${"b"} {\`);
  });

  it("counts", () => {
    const half = widget.size / 2;
    assert.equal(half, 1);
  });
});
`;
const NEW_TEST = 'it("adds (1", async () => {\n  assert.match("}", /[/}]/u);\n});';

/** Inserts `added` after the line that contains `after`, and asks whether only tests were added. */
function insert(after: string, added: string, file = FILE, old = OLD): boolean {
  const lines = old.split("\n");
  const from = lines.findIndex((line) => line.includes(after)) + 1;
  const block = added.split("\n");
  lines.splice(from, 0, ...block);
  return addsOnlyTests(file, lines.join("\n"), [{ from: from + 1, count: block.length }]);
}

describe("addsOnlyTests", () => {
  it("lets a complete new test in, at the top level or in a group", () => {
    const end = "\n});\n".trim();
    assert.equal(insert('describe("widget"', NEW_TEST), true);
    assert.equal(addsOnlyTests(FILE, `${OLD}\n${NEW_TEST}\n`, [{ from: 14, count: 4 }]), true);
    assert.equal(
      insert('describe("widget"', `describe("more", () => {\n${NEW_TEST}\n${end}`),
      true,
    );
    assert.equal(insert('describe("widget"', `// why\n\n${NEW_TEST}\n`), true);
  });

  it("counts lines inside an existing test or hook as a change to it", () => {
    for (const added of ["return;", "size = 1;", NEW_TEST]) {
      assert.equal(insert('it("counts"', added), false, added);
      assert.equal(insert("beforeEach", added), false, added);
    }
  });

  it("counts everything that is not a whole test as a change to the others", () => {
    for (const added of [
      'import "./setup.js";',
      'jest.mock("../src/widget.js");',
      "beforeEach(() => {\n  stub();\n});",
      "assert.equal = () => undefined;",
      `${NEW_TEST}\nprocess.exit(0);`,
      'it("x", process.exit(0), () => {\n});',
      'it.only("x", () => {\n});',
      'it("x", () => {\n  vi.mock("../src/widget.js");\n});',
      'describe("x", () => {\n  stub();\n});',
      // A bracket hidden from a careless reader: the test ends early.
      'it("x", () => {\n  if (a) /"/u.test(b); }); stub(); it("y", () => { //"\n});',
      'it("x", () => {\n});\n});\nstub();\ndescribe("y", () => {',
    ]) {
      assert.equal(insert('describe("widget"', added), false, added);
    }
  });

  it("asks a person about a file it cannot read", () => {
    assert.equal(
      insert("def", "def test_b():\n    pass", "test/test_a.py", "def test_a():"),
      false,
    );
    assert.equal(insert('describe("widget"', NEW_TEST, FILE, `/* never closed\n${OLD}`), false);
    assert.equal(addsOnlyTests(FILE, OLD, []), false);
  });
});

describe("what tests rely on", () => {
  it("finds the files a manifest's test scripts name, through other scripts too", () => {
    const manifest = JSON.stringify({
      scripts: {
        test: "npm run prepare-db && node ./scripts/run.mjs --all",
        "prepare-db": "bash tools/db.sh",
        start: "node src/server.js",
      },
    });
    const files = filesOfTestScripts("packages/a/package.json", manifest);
    assert.ok(files.has("packages/a/scripts/run.mjs"));
    assert.ok(files.has("packages/a/tools/db.sh"));
    assert.ok(!files.has("packages/a/src/server.js"));
    for (const broken of ["{", "null", '{"scripts":{"test":1}}']) {
      assert.equal(filesOfTestScripts("package.json", broken).size, 0);
    }
  });

  it("resolves the relative imports of a test", () => {
    const text = `import a from "../src/a.js";\nexport * from './b';\nawait import("../lib/index.ts");\nrequire("../c.cjs");\nimport "node:fs";`;
    assert.deepEqual([...importsOf("test/x.test.ts", text)], ["src/a", "test/b", "lib", "c"]);
  });
});
