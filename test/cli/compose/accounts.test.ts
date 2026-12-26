import assert from "node:assert/strict";
import { test } from "node:test";

import { agentAccounts } from "../../../src/cli/compose/accounts.js";
import type { AccountMember } from "../../../src/cli/compose/accounts.js";
import { composeRunners } from "../../../src/cli/compose/runners.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";

const member = (agentId: string, extra: Partial<AccountMember> = {}): AccountMember => ({
  ...{ agentId, signIn: "TOOL_HOME", renews: true },
  ...extra,
});

const LEASE = 300_000;
const LEASED = { leaseMs: LEASE };

test("agents with one sign-in directory share a place on their host, one run at a time", () => {
  const found = agentAccounts(
    {},
    [member("fast"), member("deep"), member("other", { signIn: "OTHER_HOME", renews: false })],
    LEASE,
  );
  const shared = {
    ...LEASED,
    account: "dir:TOOL_HOME",
    maxRuns: 1,
    everyHost: false,
    whenBusy: "wait",
  };
  assert.deepEqual(found.get("fast"), shared);
  assert.deepEqual(found.get("deep"), shared);
  assert.equal(found.get("other")?.maxRuns, null);
});

test("a named account counts every host, and the operator's number wins", () => {
  const accounts = {
    team: { when_busy: "wait" },
    big: { max_runs: 3, when_busy: "failover" },
  } as const;
  const found = agentAccounts(
    accounts,
    [
      member("a", { named: "team" }),
      member("b", { named: "team", signIn: "OTHER_HOME", renews: false }),
      member("c", { named: "big" }),
    ],
    LEASE,
  );
  const team = { ...LEASED, account: "name:team", maxRuns: 1, everyHost: true, whenBusy: "wait" };
  assert.deepEqual(found.get("a"), team);
  assert.deepEqual(found.get("b"), team, "one agent that renews limits the account");
  assert.deepEqual(found.get("c"), {
    ...LEASED,
    ...{ account: "name:big", maxRuns: 3, everyHost: true, whenBusy: "failover" },
  });
});

const config = (agents: object, accounts: object = {}) =>
  parseConfig({ ...minimal(), accounts, agents: { ...agents, helper: cli("codex", "api-key") } });
const cli = (adapter: string, mode: string, extra: object = {}) => ({
  ...{ type: "cli", adapter, auth: { mode }, ...extra },
});

test("the bundled adapters: Codex sign-ins go one at a time, Claude Code and API keys do not wait", async () => {
  const runners = await composeRunners(
    config({
      codex: cli("codex", "subscription"),
      claude: cli("claude-code", "subscription"),
      keyed: cli("codex", "api-key"),
    }),
    {
      platform: process.platform,
      configDir: "config",
      files: { readText: () => Promise.reject(new Error("no file is read")) },
      processHost: {
        spawn: () => {
          throw new Error("no process is started while composing");
        },
        killTree: () => Promise.resolve(false),
        isAlive: () => false,
      },
    },
  );
  assert.equal(runners.accountOf("codex")?.maxRuns, 1);
  assert.equal(runners.accountOf("codex")?.account, "dir:CODEX_HOME");
  assert.equal(runners.accountOf("codex")?.leaseMs, LEASE, "the default of jobs.lease");
  assert.equal(runners.accountOf("claude")?.maxRuns, null);
  assert.equal(runners.accountOf("keyed"), null);
});

test("an account that is not configured, or on an agent with an API key, is refused", () => {
  const named = { account: "team" };
  assert.throws(
    () => config({ named: cli("codex", "subscription", named) }),
    /names an account that is not configured under accounts/u,
  );
  assert.throws(
    () => config({ named: cli("codex", "api-key", named) }, { team: {} }),
    /only meaningful with auth\.mode subscription/u,
  );
  config({ named: cli("codex", "subscription", named) }, { team: {} });
});
