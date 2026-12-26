import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ConfigError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";

// Invented and of no real token format: only its length and its mix of characters matter.
const OPAQUE = "Abcdefgh1jklmnopqrstuvwxyz2ABCDEFGH3";

const parse = (root: string, more: object = {}) =>
  parseConfig(minimal({ workspace: { root, host_root: "/srv/hail-host" }, ...more }));
const refused = (run: () => unknown, path: RegExp): void => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, path);
    assert.match(error.message, /looks like an inline secret/u);
    assert.ok(!error.message.includes(OPAQUE));
    return true;
  });
};

describe("a directory in the configuration", () => {
  it("may be long and mix capitals and digits", () => {
    for (const root of [
      "/srv/Data/hail-installation-1/work",
      "/home/Example/Projects/2026/hail/work",
      "C:/Data/hail-installation-1/work-directory",
      "D:\\Data\\hail-installation-1\\work-directory",
    ]) {
      assert.equal(parse(root).workspace.root, root);
    }
  });

  it("is refused when a folder in it is a token, or when it is no path at all", () => {
    refused(() => parse(`/srv/${OPAQUE}/work`), /workspace\.root/u);
    refused(() => parse(OPAQUE), /workspace\.root/u);
  });

  it("does not loosen any other setting", () => {
    const routing = { instance_id: "/srv/Data/hail-installation-1/work" };
    refused(() => parse("/srv/hail", { routing }), /routing\.instance_id/u);
  });
});
