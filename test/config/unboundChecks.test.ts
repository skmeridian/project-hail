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
