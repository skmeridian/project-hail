import assert from "node:assert/strict";
import test from "node:test";
import { addedModuleNeeded } from "../../../src/pipeline/build/addedModules.js";

test("resolves TypeScript import, JavaScript require/export, and Python relative imports", () => {
  assert.equal(
    addedModuleNeeded({ path: "test/a.test.ts", text: 'import { x } from "../src/new.js";' }, [
      "src/new.ts",
    ]),
    "src/new.ts",
  );
  assert.equal(
    addedModuleNeeded({ path: "test/a.test.js", text: 'const x = require("../src/pkg");' }, [
      "src/pkg/index.jsx",
    ]),
    "src/pkg/index.jsx",
  );
  assert.equal(
    addedModuleNeeded({ path: "pkg/test_sample.py", text: "from .helpers import value" }, [
      "pkg/helpers/__init__.py",
    ]),
    "pkg/helpers/__init__.py",
  );
  assert.equal(
    addedModuleNeeded({ path: "pkg/test_sample.py", text: "from . import helper" }, [
      "pkg/helper.py",
    ]),
    "pkg/helper.py",
  );
});

test("resolves dynamic and export-from imports but ignores unrelated load failures", () => {
  assert.equal(
    addedModuleNeeded({ path: "test/a.mjs", text: 'await import("../src/extra.cjs");' }, [
      "src/extra.cjs",
    ]),
    "src/extra.cjs",
  );
  assert.equal(
    addedModuleNeeded({ path: "test/a.tsx", text: 'export { value } from "../src/index";' }, [
      "src/index.tsx",
    ]),
    "src/index.tsx",
  );
  assert.equal(
    addedModuleNeeded({ path: "test/a.py", text: "from .helpers import value" }, [
      "src/unrelated.py",
    ]),
    null,
  );
  assert.equal(
    addedModuleNeeded({ path: "../outside/test.py", text: "from ..secret import value" }, [
      "secret.py",
    ]),
    null,
  );
});

test("tries the source names that a written extension can stand for", () => {
  const needs = (written: string, added: string) =>
    addedModuleNeeded({ path: "test/a.test.ts", text: `import "../src/${written}";` }, [added]);
  assert.equal(needs("users.service", "src/users.service.ts"), "src/users.service.ts");
  assert.equal(needs("a.mjs", "src/a.mts"), "src/a.mts");
  assert.equal(needs("a.jsx", "src/a.tsx"), "src/a.tsx");
  assert.equal(needs("a.css", "src/a.ts"), null);
});

test("takes no import that only stands in a comment", () => {
  const line = 'import { x } from "../src/new.js";';
  for (const text of [`// ${line}`, `/* ${line} */`, `/**\n * ${line}\n */`, `# ${line}`])
    assert.equal(addedModuleNeeded({ path: "test/a.test.ts", text }, ["src/new.ts"]), null, text);
  const text = `/* about it */ ${line}`;
  assert.equal(addedModuleNeeded({ path: "test/a.test.ts", text }, ["src/new.ts"]), "src/new.ts");
});
