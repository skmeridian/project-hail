import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { manifestChangesCi } from "../../src/security/manifestChange.js";
import { judgeCalledScripts } from "../../src/security/outcome.js";

const BASE = { version: "1.0.0", scripts: { test: "node --test" }, dependencies: { widget: "1" } };
const changed = (patch: object): boolean =>
  manifestChangesCi(JSON.stringify(BASE), JSON.stringify({ ...BASE, ...patch }));

describe("manifestChangesCi", () => {
  it("is false for another version and other dependencies", () => {
    assert.equal(changed({}), false);
    const deps = { dependencies: { widget: "2" }, devDependencies: { gadget: "1" } };
    assert.equal(changed({ version: "1.0.1", ...deps }), false);
  });

  it("is true for every field that says what runs, and for an unknown one", () => {
    const fields = ["scripts", "packageManager", "config", "pnpm", "overrides", "resolutions"];
    for (const field of [...fields, "workspaces", "type", "something-new"]) {
      assert.equal(changed({ [field]: { a: "b" } }), true, field);
    }
    const { version, dependencies } = BASE;
    assert.equal(
      manifestChangesCi(JSON.stringify(BASE), JSON.stringify({ version, dependencies })),
      true,
      "a field that is gone",
    );
  });

  it("is true for a file that is new, gone or no object", () => {
    const text = JSON.stringify(BASE);
    for (const other of [null, "", "{", "[]", "null", `${text}}`]) {
      assert.equal(manifestChangesCi(text, other), true, String(other));
      assert.equal(manifestChangesCi(other, text), true, String(other));
    }
  });
});

describe("judgeCalledScripts and the root manifest", () => {
  const definitions = [{ path: "ci/build.yml", text: "run: pnpm test" }];
  const outcome = (after: object, files = ["package.json"]) => {
    const manifest = { before: JSON.stringify(BASE), after: JSON.stringify(after) };
    return judgeCalledScripts(files, definitions, manifest).outcome;
  };

  it("counts it only when the change can alter what CI runs", () => {
    assert.equal(outcome({ ...BASE, dependencies: {} }), "clean");
    assert.equal(outcome({ ...BASE, scripts: {} }), "blocked");
    assert.equal(judgeCalledScripts(["package.json"], definitions).outcome, "blocked");
  });
});
