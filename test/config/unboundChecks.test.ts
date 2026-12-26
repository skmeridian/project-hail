import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const warned = (required: unknown[], mode = "shadow"): string[] =>
  checkConfig(minimal({ repos: { "octo-org/widgets": { mode, checks: { required } } } }))
    .warnings.filter(({ path }) => path.includes("checks.required"))
    .map(({ path, message }) => `${path} ${message}`);

describe("a required check without the app that must report it", () => {
  it("is a warning of its own that names the repository and the check", () => {
    const found = warned(["build", { name: "lint", source: "app:4242" }, "test-*"]);
    assert.equal(found.length, 2);
    assert.match(
      found[0] ?? "",
      /octo-org\/widgets.*required\[0\] names the check "build" without/u,
    );
    assert.match(
      found[1] ?? "",
      /octo-org\/widgets.*required\[2\] names the check "test-\*" without/u,
    );
  });

  it("is a warning as well when the source is a name and not an id", () => {
    for (const source of ["example-ci", "15368", "app:example-ci", "ci-app[bot]"]) {
      const found = warned([{ name: "build", source }]);
      assert.equal(found.length, 1, source);
      assert.match(
        found[0] ?? "",
        /required\[0\] binds the check "build" to a source that is not an id/u,
      );
    }
    const ids = ["app:4242", "app:4242:workflow:.github/workflows/ci.yml", "user:5150", "policy:7"];
    assert.deepEqual(warned(ids.map((source) => ({ name: "build", source }))), []);
  });

  it("is nothing when every check names its app, or the repository is off", () => {
    assert.deepEqual(warned([{ name: "build", source: "app:4242" }]), []);
    assert.deepEqual(warned(["build"], "off"), []);
  });

  it("is printed by `hail config check`", () => {
    const raw = minimal({ repos: { "octo-org/widgets": { checks: { required: ["build"] } } } });
    assert.match(
      formatConfigCheck(checkConfig(raw)),
      /every merge is blocked\. Write it as \{ name, source \}/u,
    );
  });
});
