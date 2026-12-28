import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const repo = "octo-org/widgets";

function withFix(where: "defaults" | "repo", fix: Raw, other: Raw = {}): Raw {
  const base = minimal();
  const defaults = { ...(base["defaults"] as Raw), ...(where === "defaults" ? { fix } : other) };
  const repos = {
    [repo]: where === "repo" ? { fix } : other,
  };
  return { ...base, defaults, repos };
}

describe("fix.decide_first", () => {
  it("defaults to off, an empty model list and 10 minutes", () => {
    const { fix } = widgets(minimal());
    assert.equal(fix.decide_first, false);
    assert.deepEqual(fix.decide_first_models, []);
    assert.equal(fix.decide_first_minutes, 10);
  });

  it("requires a non-empty model list only when the step is on", () => {
    const message =
      /is required when fix\.decide_first is true: name the models this step may run with/u;
    assertIssue(
      withFix("repo", { decide_first: true }),
      "defaults.fix.decide_first_models",
      message,
    );
    assertIssue(
      withFix("repo", { decide_first: true, decide_first_models: [] }),
      `repos["${repo}"].fix.decide_first_models`,
      message,
    );
    assertIssue(
      withFix("defaults", { decide_first: true }),
      "defaults.fix.decide_first_models",
      message,
    );
    const fromRepo = widgets(
      withFix("repo", { decide_first: true }, { fix: { decide_first_models: ["any-model"] } }),
    );
    assert.deepEqual(fromRepo.fix.decide_first_models, ["any-model"]);
    const fromDefaults = widgets(
      withFix(
        "defaults",
        { decide_first_models: ["helper", "helper"] },
        { fix: { decide_first: true } },
      ),
    );
    assert.equal(fromDefaults.fix.decide_first, true);
    assert.deepEqual(fromDefaults.fix.decide_first_models, ["helper", "helper"]);
    assert.equal(
      widgets(withFix("repo", { decide_first: false, decide_first_models: [] })).fix.decide_first,
      false,
    );
  });

  it("bounds the model list and the time limit", () => {
    assertIssue(
      withFix("defaults", {
        decide_first_models: Array.from({ length: 33 }, (_, index) => `m${String(index)}`),
      }),
      "defaults.fix.decide_first_models",
      /at most 32/u,
    );
    assertIssue(
      withFix("defaults", { decide_first_models: [""] }),
      "defaults.fix.decide_first_models[0]",
      /./u,
    );
    assertIssue(
      withFix("defaults", { decide_first_models: [" model"] }),
      "defaults.fix.decide_first_models[0]",
      /whitespace/u,
    );
    for (const minutes of [0, 121]) {
      assertIssue(
        withFix("defaults", { decide_first_minutes: minutes }),
        "defaults.fix.decide_first_minutes",
        /1 to 120/u,
      );
    }
    assertIssue(
      withFix("defaults", { decide_first_minutes: 10.5 }),
      "defaults.fix.decide_first_minutes",
      /int/u,
    );
    assert.equal(
      widgets(withFix("defaults", { decide_first_minutes: 1 })).fix.decide_first_minutes,
      1,
    );
    assert.equal(
      widgets(withFix("defaults", { decide_first_minutes: 120 })).fix.decide_first_minutes,
      120,
    );
  });

  it("warns that a changed value has no effect yet, and is quiet about the defaults", () => {
    const quiet = checkConfig(minimal()).warnings.map(({ message }) => message);
    assert.deepEqual(
      quiet.filter((message) => /decide_first/u.test(message)),
      [],
    );
    const warnings = checkConfig(
      withFix("repo", {
        decide_first: true,
        decide_first_models: ["helper"],
        decide_first_minutes: 11,
      }),
    ).warnings.map(({ path, message }) => `${path} ${message}`);
    assert.ok(
      warnings.some((line) => /fix\.decide_first is set and has no effect yet/u.test(line)),
    );
    assert.ok(
      warnings.some((line) => /decide_first_models is set and has no effect yet/u.test(line)),
    );
    assert.ok(
      warnings.some((line) => /decide_first_minutes is set and has no effect yet/u.test(line)),
    );
  });
});
