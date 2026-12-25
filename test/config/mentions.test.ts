import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

type Raw = Record<string, unknown>;

function check(mentions: Raw, kind = "github", webhook: Raw = {}) {
  const config = minimal() as { forges: Record<string, Raw>; defaults: Raw };
  const [id = ""] = Object.keys(config.forges);
  config.forges[id] = { ...config.forges[id], ...webhook, kind };
  config.defaults = { ...config.defaults, mentions };
  const { problems, warnings } = checkConfig(config);
  // Other sections may have something to say about the minimal configuration too.
  return { problems, warnings: warnings.filter((issue) => issue.path.includes(".mentions")) };
}

describe("the mentions section", () => {
  it("is empty by default and accepts names that fit the code host", () => {
    assert.equal(checkConfig(minimal()).ok, true);
    const report = check({ people: ["alice"], teams: ["octo-org/widget-team"] });
    assert.deepEqual([report.problems, report.warnings], [[], []]);
  });

  it("refuses a name the code host could not mention, and says what is needed", () => {
    const report = check({ people: ["@alice"], teams: ["widget-team"] });
    assert.deepEqual(
      report.problems.map((issue) => issue.path),
      ["defaults.mentions.people[0]", "defaults.mentions.teams[0]"],
    );
    assert.match(report.problems[0]?.message ?? "", /a login, without the @, on github/u);
  });

  it("warns that teams have no effect where the code host has no way to mention one", () => {
    const report = check({ teams: ["leads"] }, "bitbucket", {
      auth: { type: "token", token: "${env:T}" },
    });
    assert.deepEqual(report.problems, []);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0]?.path ?? "", /mentions\.teams$/u);
    assert.match(report.warnings[0]?.message ?? "", /cannot mention a team on bitbucket/u);
  });
});
