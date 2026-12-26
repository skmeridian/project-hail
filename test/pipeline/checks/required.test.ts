import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChecksConfig, Readable, RequiredSpec } from "../../../src/pipeline/checks/index.js";
import { resolveRequired } from "../../../src/pipeline/checks/index.js";
import type { RequiredInput } from "../../../src/pipeline/checks/required.js";
import { ok, UNREADABLE } from "./fixtures.js";

interface Cfg {
  readonly required?: readonly (string | RequiredSpec)[];
  readonly ignore?: readonly string[];
  readonly scope?: ChecksConfig["scope"];
}
const reported = ["build", "lint", "test (node 22)", "test (node 24)", "coverage/report"].map(
  (name) => ({ name, sourceId: "ci" }),
);

function spec(value: string | RequiredSpec): RequiredSpec {
  return typeof value === "string" ? { name: value } : value;
}

/** Resolved entries as `name` or `name@source`. */
function names(
  forgeRequired: Readable<readonly RequiredSpec[]> | null,
  config: Cfg,
  seen: RequiredInput["reported"] = reported,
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
    e.sourceId === undefined ? e.name : `${e.name}@${e.sourceId}`,
  );
}

describe("resolveRequired", () => {
  it("is empty when nothing requires anything", () => {
    assert.deepEqual(names(null, {}), []);
    assert.deepEqual(names(ok([]), {}), []);
  });

  it("takes the forge's required checks, reported or not, with their source binding", () => {
    assert.deepEqual(names(ok([{ name: "ci" }, { name: "build", sourceId: "ci-app" }]), {}), [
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
    assert.deepEqual(names(null, { required: [{ name: "test *", sourceId: "ci" }] }), [
      "test (node 22)@ci",
      "test (node 24)@ci",
    ]);
  });

  it("a glob bound to a source does not expand over another source's results", () => {
    const seen = [
      { name: "test a", sourceId: "other-app" },
      { name: "test b", sourceId: "ci" },
    ];
    assert.deepEqual(names(null, { required: [{ name: "test *", sourceId: "ci" }] }, seen), [
      "test b@ci",
    ]);
    assert.deepEqual(
      names(null, { required: [{ name: "test *", sourceId: "ci" }] }, seen.slice(0, 1)),
      ["test *@ci"],
    );
  });

  it("keeps a bound and an unbound requirement for one name apart", () => {
    assert.deepEqual(names(ok([{ name: "build", sourceId: "ci" }]), { required: ["build"] }), [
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

  it("never lets ignore drop a check the forge requires", () => {
    const forge = ok([{ name: "build", sourceId: "ci" }, { name: "coverage/report" }]);
    assert.deepEqual(names(forge, { ignore: ["coverage/*"] }), ["build@ci", "coverage/report"]);
    // Not by exact name, not by a catch-all, and not when configuration repeats the name.
    assert.deepEqual(names(forge, { ignore: ["build", "*"] }), ["build@ci", "coverage/report"]);
    assert.deepEqual(names(forge, { required: ["lint"], ignore: ["*"] }), [
      "build@ci",
      "coverage/report",
    ]);
    assert.deepEqual(names(forge, { scope: "all", ignore: ["*"] }), [
      "build@ci",
      "coverage/report",
    ]);
  });

  it("removes ignored names and globs from the configured set", () => {
    assert.deepEqual(
      names(null, { required: ["build", "coverage/report"], ignore: ["coverage/*"] }),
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
      ["build@ci", "ci", "test (node 22)@ci", "test (node 24)@ci"],
    );
  });

  it("names the producer of a result that its workflow file keeps from counting", () => {
    const otherWorkflow = { withheldSourceId: "ci:workflow:a.yml", path: "a.yml" };
    const seen = [{ name: "build", otherWorkflow }];
    const bound = { name: "bui*", sourceId: "ci:workflow:a.yml" };
    // Never without a producer: that would ask the operator to name one.
    assert.deepEqual(names(ok([]), { scope: "all" }, seen), ["build@ci:workflow:a.yml"]);
    assert.deepEqual(names(ok([]), { required: [bound] }, seen), ["build@ci:workflow:a.yml"]);
  });

  it("scope required leaves unrequired reported checks out", () => {
    assert.deepEqual(names(null, { required: ["build"] }), ["build"]);
  });
});

describe("a pattern of the code host itself", () => {
  const ci = { name: "ci/*", byHost: true, pattern: true } as const;
  const seen = (...all: string[]) => all.map((name) => ({ name, sourceId: "user:7" }));

  it("requires every identified result that matches, and stays when nothing does", () => {
    assert.deepEqual(names(ok([ci]), {}, seen("ci/a", "ci/b", "docs")), ["ci/a", "ci/b"]);
    assert.deepEqual(names(ok([ci]), {}, seen("docs")), ["ci/*"]);
  });

  it("cannot be switched off by an ignored name", () => {
    assert.deepEqual(names(ok([ci]), { ignore: ["*"] }, seen("ci/a")), ["ci/a"]);
  });
});
