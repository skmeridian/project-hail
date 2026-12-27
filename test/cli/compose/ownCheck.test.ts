import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ownCheckOf, withoutOwnCheck } from "../../../src/cli/compose/ownCheck.js";
import {
  failingChecksAt,
  queueChecksAt,
  requiredChecksOf,
} from "../../../src/cli/compose/requiredChecks.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { CheckRun, RequiredCheck } from "../../../src/forge/types.js";
import { minimal } from "../../config/fixtures.js";
import { OWN_SOURCE } from "../../fakes/codeHost/repoServices.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const NAME = "hail/review";
function repoWith(checks: object) {
  const app = { type: "app", app_id: 4242, private_key: "${env:HAIL_APP_KEY}" };
  const main = {
    kind: "github",
    auth: app,
    bot_id: "4000",
    webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
  };
  const config = parseConfig(
    minimal({
      forges: { main },
      repos: { "octo-org/widgets": { review: { internal: "required" }, checks } },
    }),
  );
  const repo = configFor(config, "octo-org/widgets");
  assert.ok(repo);
  return repo;
}
const repo = repoWith({ publish: { enabled: true } });
const host = new FakeCodeHost();
const pull = host.addPr({ slug: "octo-org/widgets" });
const HEAD = pull.headSha;
const run = (name: string, sourceId: string, conclusion: "success" | "failure"): CheckRun => ({
  ...{ name, sourceId, conclusion, status: "completed", headSha: HEAD },
});
const CI = run("unit", "app:15368", "success");

async function verdict(runs: readonly CheckRun[], checks: readonly RequiredCheck[], of = repo) {
  const required = { ok: true, value: { checks, unread: null } } as const;
  const material = { repo: of, runs: { ok: true, value: runs } as const, host: required };
  const left = withoutOwnCheck(await ownCheckOf(host, of), material);
  return requiredChecksOf(left.repo, HEAD, left.runs, left.host).verdict;
}

describe("Hail's own check among the required ones", () => {
  const asked = [{ name: "unit" }, { name: NAME, sourceId: OWN_SOURCE }];

  it("is neither waited for nor taken for a failed test", async () => {
    assert.equal(await verdict([CI], asked), "green", "the gate publishes it itself");
    assert.equal(await verdict([CI, run(NAME, OWN_SOURCE, "failure")], asked), "green");
    assert.equal(await verdict([CI], [{ name: "unit" }, { name: NAME }]), "green");
    const UNIT = { name: "unit", source: "app:15368" };
    const named = repoWith({ publish: { enabled: true }, required: [UNIT, NAME] });
    assert.equal(await verdict([CI], [], named), "green");
  });

  it("leaves out the check for another merger too, only where Hail publishes it", async () => {
    const CLEAR = "hail/clear";
    const two = repoWith({ publish: { enabled: true, clear: CLEAR } });
    const both = [...asked, { name: CLEAR, sourceId: OWN_SOURCE }];
    assert.equal(await verdict([CI], both, two), "green");
    assert.equal(await verdict([CI], both), "pending");
  });

  it("stays required where another producer has to report it, or Hail publishes none", async () => {
    const other = [{ name: "unit" }, { name: NAME, sourceId: "app:9999" }];
    assert.equal(await verdict([CI], other), "pending");
    assert.equal(await verdict([CI, run(NAME, "app:9999", "failure")], other), "red");
    assert.equal(await verdict([CI], asked, repoWith({})), "pending");
  });

  it("does not count as a check when nothing else is required", async () => {
    assert.notEqual(await verdict([], [{ name: NAME }]), "green");
  });

  it("is never handed to the fixer", async () => {
    host.setCheck(pull.ref.repo, HEAD, run(NAME, OWN_SOURCE, "failure"));
    host.setRequiredChecks(pull.ref.repo, pull.baseBranch, {
      checks: [{ name: NAME }],
      unread: null,
    });
    assert.deepEqual(await failingChecksAt(host, repo, pull), []);
  });

  it("is no test on the commit of a merge queue either, failed or not finished", async () => {
    const BUILT = "b".repeat(40);
    const at = (found: CheckRun): void => {
      host.setCheck(pull.ref.repo, BUILT, { ...found, headSha: BUILT });
    };
    at(run(NAME, OWN_SOURCE, "failure"));
    const read = () => queueChecksAt(host, repo, pull.ref.repo, BUILT, "main");
    // Alone it says nothing about the tests, so they are not known.
    await assert.rejects(read(), /no check reported/u);
    at(run("unit", "app:15368", "success"));
    assert.deepEqual(await read(), {
      failed: [],
      running: false,
      checks: [{ name: "unit", state: "passed", sourceId: "app:15368" }],
    });
    at(run("unit", "app:15368", "failure"));
    // Pending while something is in the way: nobody may wait for it to end.
    host.setCheck(pull.ref.repo, BUILT, {
      ...{ name: NAME, sourceId: OWN_SOURCE, status: "in_progress", headSha: BUILT },
    });
    const { failed, running } = await read();
    assert.deepEqual([failed.map(({ name }) => name), running], [["unit"], false]);
  });
});
