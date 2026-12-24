import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChecksConfig, Readable, RequiredSpec } from "../../../src/pipeline/checks/index.js";
import { resolveRequired } from "../../../src/pipeline/checks/index.js";
import { ok, UNREADABLE } from "./fixtures.js";

interface Cfg {
  readonly required?: readonly (string | RequiredSpec)[];
  readonly ignore?: readonly string[];
  readonly scope?: ChecksConfig["scope"];
}
const reported = ["build", "lint", "test (node 22)", "test (node 24)", "coverage/report"].map(
  (name) => ({ name, source: "ci" }),
);

function spec(value: string | RequiredSpec): RequiredSpec {
  return typeof value === "string" ? { name: value } : value;
}

/** Resolved entries as `name` or `name@source`. */
function names(
  forgeRequired: Readable<readonly RequiredSpec[]> | null,
  config: Cfg,
  seen: readonly { name: string; source?: string }[] = reported,
): readonly string[] | "unreadable" {
  const result = resolveRequired({
    forgeRequired,
    reported: seen,
    config: {
      required: (config.required ?? []).map(spec),
      ignore: config.ignore ?? [],
      scope: config.scope ?? "required",
    },
  });
  if (!result.ok) return "unreadable";
  return result.value.entries.map((e) =>
    e.source === undefined ? e.name : `${e.name}@${e.source}`,
  );
}

describe("resolveRequired", () => {
  it("is empty when nothing requires anything", () => {
    assert.deepEqual(names(null, {}), []);
    assert.deepEqual(names(ok([]), {}), []);
  });

  it("takes the forge's required checks, reported or not, with their source binding", () => {
    assert.deepEqual(names(ok([{ name: "ci" }, { name: "build", source: "ci-app" }]), {}), [
      "build@ci-app",
      "ci",
    ]);
  });

  it("never reads a forge-required name as a pattern", () => {
    assert.deepEqual(names(ok([{ name: "test *" }]), {}), ["test *"]);
  });

  it("is unreadable when the forge's required checks could not be read", () => {
    assert.equal(names(UNREADABLE, { required: ["build"] }), "unreadable");
    assert.equal(names({ ok: false, why: "rate-limited" }, {}), "unreadable");
  });

  it("passes the reason for an unreadable set through", () => {
    const result = resolveRequired({
      forgeRequired: { ok: false, why: "rate-limited", detail: "retry later" },
      reported,
      config: { required: [], ignore: [], scope: "required" },
    });
    assert.deepEqual(result, { ok: false, why: "rate-limited", detail: "retry later" });
  });

  it("adds configured literal names even when they never reported", () => {
    assert.deepEqual(names(null, { required: ["build", "deploy-preview"] }), [
      "build",
      "deploy-preview",
    ]);
  });

  it("expands globs against the reported checks", () => {
    assert.deepEqual(names(null, { required: ["test *"] }), ["test (node 22)", "test (node 24)"]);
  });

  it("keeps a glob that matched nothing, so it shows up as missing", () => {
    assert.deepEqual(names(null, { required: ["e2e *"] }), ["e2e *"]);
    assert.deepEqual(names(null, { required: ["test *"] }, []), ["test *"]);
  });

  it("carries a source binding onto the names a glob expands to", () => {
    assert.deepEqual(names(null, { required: [{ name: "test *", source: "ci" }] }), [
      "test (node 22)@ci",
      "test (node 24)@ci",
    ]);
  });

  it("a glob bound to a source does not expand over another source's results", () => {
    const seen = [
      { name: "test a", source: "other-app" },
      { name: "test b", source: "ci" },
    ];
    assert.deepEqual(names(null, { required: [{ name: "test *", source: "ci" }] }, seen), [
      "test b@ci",
    ]);
    assert.deepEqual(
      names(null, { required: [{ name: "test *", source: "ci" }] }, seen.slice(0, 1)),
      ["test *@ci"],
    );
  });

  it("keeps a bound and an unbound requirement for one name apart", () => {
    assert.deepEqual(names(ok([{ name: "build", source: "ci" }]), { required: ["build"] }), [
      "build",
      "build@ci",
    ]);
  });

  it("unions forge and configuration without duplicates", () => {
    assert.deepEqual(
      names(ok([{ name: "build" }, { name: "ci" }]), { required: ["build", "lint"] }),
      ["build", "ci", "lint"],
    );
  });

  it("removes ignored names and globs, also from the forge's set", () => {
    assert.deepEqual(
      names(ok([{ name: "build" }, { name: "coverage/report" }]), { ignore: ["coverage/*"] }),
      ["build"],
    );
    assert.deepEqual(names(null, { required: ["test *"], ignore: ["test (node 24)"] }), [
      "test (node 22)",
    ]);
  });

  it("an unmatched required glob can be ignored by writing the same pattern", () => {
    assert.deepEqual(names(null, { required: ["e2e *", "build"], ignore: ["e2e *"] }), ["build"]);
  });

  it("scope all adds every reported check that is not ignored", () => {
    assert.deepEqual(
      names(ok([{ name: "ci" }]), { scope: "all", ignore: ["coverage/*", "lint"] }),
      ["build", "ci", "test (node 22)", "test (node 24)"],
    );
  });

  it("scope required leaves unrequired reported checks out", () => {
    assert.deepEqual(names(null, { required: ["build"] }), ["build"]);
  });
});
