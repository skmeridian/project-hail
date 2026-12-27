import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const ROOTS = {
  root: "/srv/hail/work",
  host_root: "/srv/hail/host",
  accept_detection_only: true,
};
const BUILDER = { id: "9001", login: "builder-bot[bot]" };

const checked = (repo: Raw = {}, over: Raw = {}) =>
  checkConfig({
    ...minimal(),
    routing: { instance_id: "hail-a" },
    workspace: ROOTS,
    repos: { "octo-org/widgets": { mode: "shadow", ...repo } },
    ...over,
  });

const messages = (repo: Raw = {}, over: Raw = {}): string =>
  checked(repo, over)
    .startProblems.map((problem) => problem.message)
    .join("\n");

describe("trust.bot_authors", () => {
  it("is empty by default and then changes nothing about starting", () => {
    assert.deepEqual(widgets(minimal()).trust.bot_authors, []);
    assert.deepEqual(checked().startProblems, []);
    assert.deepEqual(checked({ trust: { bot_authors: [BUILDER] } }).startProblems, []);
  });

  it("refuses a live repository, Hail's own account, a role, and an App id", () => {
    const live = messages({ mode: "live", trust: { bot_authors: [BUILDER] } });
    assert.match(live, /shadow mode until it was tried/u);
    assert.doesNotMatch(live, /shadow mode only/u);
    assert.doesNotMatch(live, /only a GitHub repository/u);

    assert.match(
      messages({ trust: { bot_authors: [{ id: "4000", login: "hail-bot[bot]" }] } }),
      /Hail's own account/u,
    );

    const maintainer = messages({
      trust: {
        maintainers: [{ id: "1001", login: "alice" }, BUILDER],
        bot_authors: [BUILDER],
      },
    });
    assert.match(maintainer, /also holds the maintainer role/u);

    const contributor = messages({
      trust: { maintainers: ["1001"], command_authors: ["9001"], bot_authors: [BUILDER] },
    });
    assert.match(contributor, /also holds the contributor role/u);

    const operator = messages({
      trust: { maintainers: ["1001"], bot_authors: [BUILDER] },
      authz: { roles: { operator: { users: ["9001"] } } },
    });
    assert.match(operator, /also holds the operator role/u);

    const base = minimal();
    const defaults = base["defaults"] as Raw;
    const app = messages(
      {},
      {
        defaults: {
          ...defaults,
          trust: {
            maintainers: [{ id: "1002", login: "alice" }],
            bot_authors: [{ id: "1001", login: "builder-bot[bot]" }],
          },
        },
      },
    );
    assert.match(app, /id of an App/u);
    assert.doesNotMatch(app, /also holds the/u);
  });
});
