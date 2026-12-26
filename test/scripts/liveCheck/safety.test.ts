import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  APP_ID_VARIABLE,
  KEY_FILE_VARIABLE,
  MARKER_PATH,
  REPOSITORY_VARIABLE,
  markerText,
  readRequest,
  refusals,
} from "../../../scripts/live-check/safety.js";
import type { Inventory } from "../../../scripts/live-check/safety.js";

const SLUG = "octo-org/widgets-testbed";
const ENV = {
  [REPOSITORY_VARIABLE]: SLUG,
  [APP_ID_VARIABLE]: "1001",
  [KEY_FILE_VARIABLE]: "key.pem",
};

describe("live check: the request", () => {
  it("is complete when the repository is named twice", () => {
    assert.deepEqual(readRequest([SLUG], ENV), { slug: SLUG, appId: 1001, keyFile: "key.pem" });
  });

  const refused: [string, string[], Record<string, string | undefined>, RegExp][] = [
    ["no argument", [], ENV, /exactly one argument/u],
    ["an option instead of a repository", ["--write"], ENV, /exactly one argument/u],
    ["a second argument", [SLUG, "--write"], ENV, /exactly one argument/u],
    ["a name with a path in it", ["octo-org/x/../widgets-testbed"], ENV, /owner\/name/u],
    ["a name that is no test repository", ["octo-org/widgets"], ENV, /does not end in -testbed/u],
    ["an owner that only looks like one", ["octo-testbed/widgets"], ENV, /does not end in/u],
    [
      "no variable",
      [SLUG],
      { ...ENV, [REPOSITORY_VARIABLE]: undefined },
      /_REPOSITORY is not set/u,
    ],
    [
      "another repository in the variable",
      [SLUG],
      { ...ENV, [REPOSITORY_VARIABLE]: "octo-org/gadgets-testbed" },
      /_REPOSITORY names another repository$/u,
    ],
    ["no App id", [SLUG], { ...ENV, [APP_ID_VARIABLE]: "Iv1.x" }, /_APP_ID is not set/u],
    ["no key file", [SLUG], { ...ENV, [KEY_FILE_VARIABLE]: "" }, /_APP_KEY_FILE is not set/u],
  ];
  for (const [what, argv, env, message] of refused) {
    it(`is refused with ${what}`, () => {
      const answer = readRequest(argv, env);
      assert.ok("refused" in answer);
      assert.match(answer.refused, message);
    });
  }
});

describe("live check: what the repository holds", () => {
  const own = { title: "Live check: a change", isPullRequest: true, appId: 1001 };
  const good: Inventory = {
    ...{ slug: SLUG, id: 5001, fork: false, archived: false, defaultBranch: "main" },
    marker: markerText(SLUG, 5001),
    branches: ["main", "live-check-rules", "live-check/r1/head"],
    files: [MARKER_PATH],
    rulesFiles: [MARKER_PATH, "live-check/r1.txt"],
    ...{ tags: 0, releases: 0, items: [own] },
  };
  const judge = (change: Partial<Inventory> = {}): string[] =>
    refusals({ ...good, ...change }, { slug: SLUG, appId: 1001 });

  it("passes when all of it is the tool's own, whatever the line ends are", () => {
    assert.deepEqual(judge(), []);
    assert.deepEqual(judge({ marker: markerText(SLUG, 5001).replaceAll("\n", "\r\n") }), []);
  });

  const cases: [string, Partial<Inventory>, RegExp][] = [
    ["a renamed repository", { slug: "octo-org/other" }, /renamed or moved/u],
    ["a fork", { fork: true }, /fork/u],
    ["an archived repository", { archived: true }, /archived/u],
    ["no marker", { marker: null, files: [] }, /has no file/u],
    ["the marker of another repository", { marker: markerText(SLUG, 5002) }, /about another/u],
    [
      "another default branch of its own",
      { defaultBranch: "live-check-rules", branches: ["live-check-rules"] },
      /default branch/u,
    ],
    ["a foreign branch", { branches: ["main", "feature"] }, /1 branch/u],
    ["a branch that only looks like its own", { branches: ["main", "live-checks"] }, /1 branch/u],
    ["a foreign file", { files: [MARKER_PATH, "src/a.ts", "live-check/x"] }, /2 file/u],
    ["a foreign file on the rules branch", { rulesFiles: ["src/a.ts"] }, /1 file.*rules/u],
    ["a tag", { tags: 1 }, /1 tag/u],
    ["a release", { releases: 2 }, /2 release/u],
    ["an issue", { items: [{ ...own, isPullRequest: false }] }, /1 issue/u],
    ["a person's pull request", { items: [{ ...own, appId: null }] }, /1 issue/u],
    ["another App's pull request", { items: [{ ...own, appId: 1002 }] }, /1 issue/u],
    [
      "its App's pull request about something else",
      { items: [{ ...own, title: "Fix" }] },
      /1 iss/u,
    ],
  ];
  for (const [what, change, message] of cases) {
    it(`refuses ${what}`, () => {
      const said = judge(change);
      assert.equal(said.length, 1, said.join("; "));
      assert.match(said[0] ?? "", message);
    });
  }
});
