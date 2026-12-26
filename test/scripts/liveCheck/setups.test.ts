import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RULES_BRANCH } from "../../../scripts/live-check/safety.js";
import { describeSetup, nameSetup } from "../../../scripts/live-check/setups.js";
import { HostError } from "../../../src/forge/types.js";
import type { RequiredChecks } from "../../../src/forge/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const BASE = "/repos/octo-org/widgets-testbed";
const review = (author: number, may: boolean | null) => ({
  ...{ authorCanPushToRepository: may, author: { databaseId: author } },
});

/** The lines for an invented repository; `answers` are by path. A missing one is refused. */
async function lines(answers: Readonly<Record<string, unknown>>, mayBypass: boolean | null) {
  const host = new FakeCodeHost({ botId: "9001" });
  const repo = host.addRepo("octo-org/widgets-testbed");
  host.setBranch(repo, RULES_BRANCH, "a".repeat(40));
  host.enableMergeQueue(repo, RULES_BRANCH);
  const required: RequiredChecks = {
    ...{ checks: [{ name: "live-check" }], unread: null, unevaluated: [] },
    leftToHost: [{ rules: ["x"], mayBypass, confirmable: true }],
  };
  const reads = Object.create(host, {
    checks: { value: { ...host.checks, requiredFor: () => Promise.resolve(required) } },
  }) as FakeCodeHost;
  const answer = (path: string): Promise<unknown> =>
    path in answers
      ? Promise.resolve(answers[path])
      : Promise.reject(new HostError("forbidden", "words of the code host"));
  const api = {
    json: ({ path }: { path: string }) => answer(path),
    paginate: async ({ path }: { path: string }) => (await answer(path)) as unknown[],
    graphql: async (query: string, _: unknown, context: { asWriter?: boolean }) => {
      const key = query.includes("reviews") ? "reviews" : `push:${String(context.asWriter)}`;
      return (await answer(key)) as Record<string, unknown>;
    },
  };
  return describeSetup(api, reads, repo, 9001);
}

const may = (viewerCanPush: boolean) => ({
  repository: { ref: { refUpdateRule: { viewerCanPush } } },
});
const ANSWERS = {
  [`${BASE}/branches/${RULES_BRANCH}`]: { protection: { enabled: false } },
  [`${BASE}/rules/branches/${RULES_BRANCH}`]: [{ ruleset_id: 5 }, { ruleset_id: 5 }],
  [`${BASE}/rulesets/5`]: { current_user_can_bypass: "never" },
  "push:false": may(false),
  "push:true": { repository: { ref: { refUpdateRule: null } } },
  reviews: {
    repository: {
      pullRequests: {
        nodes: [
          { reviews: { nodes: [review(9001, true), review(7, true)] } },
          { reviews: { nodes: [review(8, false)] } },
        ],
      },
    },
  },
};

describe("live check: how the branch with rules is set up", () => {
  it("names the set-up and what comes next", () => {
    const next = (classic: boolean, ...rulesets: ("never" | "always" | "exempt")[]) =>
      nameSetup({ classic, rulesets }).join(" -> ");
    assert.match(next(false), /^none -> a ruleset, with the App not on/u);
    assert.match(next(true), /^classic branch protection alone -> a ruleset, with the App not on/u);
    assert.match(next(false, "never"), /not on its bypass list -> .* as `always`$/u);
    assert.match(next(false, "always", "always"), /as `always` -> classic .* off the bypass list/u);
    assert.match(next(true, "never"), /^classic .* together -> nothing/u);
    assert.match(next(false, "never", "always"), /^one this tool does not know \(never, always\)/u);
  });

  it("is told with what Hail makes of it", async () => {
    assert.deepEqual(await lines(ANSWERS, false), [
      "Set-up of live-check-rules: a ruleset, with the App not on its bypass list; may bypass: never. For the next run: a ruleset, with the App on its bypass list as `always`",
      "What Hail makes of it: it may bypass: no",
      "Requires the check live-check: yes",
      "Has a merge queue: yes",
      "May push there, asked with the token for reads: no",
      "May push there, asked with the token for writes: not told",
      "Reviews whose author may push, as the code host says: 1 of 1 by the App, 1 of 2 by others",
    ]);
  });

  it("repeats no word that is not on the list, and no text of an error", async () => {
    const strange = { ...ANSWERS, [`${BASE}/rulesets/5`]: { current_user_can_bypass: "olivia" } };
    const text = (await lines(strange, null)).join("\n");
    assert.match(text, /does not know \(another word\)/u);
    assert.match(text, /it may bypass: not told/u);
    const refused = (await lines({}, null)).join("\n");
    assert.match(refused, /Set-up of live-check-rules: could not be read \(forbidden\)/u);
    assert.doesNotMatch(text + refused, /olivia|words of the code host/u);
  });

  it("is only said to be missing without the branch", async () => {
    const host = new FakeCodeHost({ botId: "9001" });
    const repo = host.addRepo("octo-org/widgets-testbed");
    const refuse = () => Promise.reject(new HostError("forbidden", "no"));
    const api = { json: refuse, paginate: refuse, graphql: refuse };
    const [first, ...rest] = await describeSetup(api, host, repo, null);
    assert.equal(first, "Set-up of live-check-rules: a person has not made this branch");
    assert.equal(rest.length, 1);
  });
});
