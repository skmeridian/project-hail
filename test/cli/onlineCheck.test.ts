import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CloneProbe } from "../../src/cli/compose/cloneProbe.js";
import { trialFindings } from "../../src/cli/compose/onlineCheck.js";
import type { OnlineFindings } from "../../src/cli/compose/onlineCheck.js";
import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { HostError } from "../../src/forge/types.js";
import type { ForgeRegistry, RequiredChecks } from "../../src/forge/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { minimal } from "../config/fixtures.js";
import type { Raw } from "../config/fixtures.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import type { FakeCodeHostOptions } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { memoryFetch, testContext } from "./support.js";

const SLUG = "octo-org/widgets";
const REPO = { forgeId: "main", slug: SLUG };
const READABLE: CloneProbe = () => Promise.resolve("readable");

/** A repository on which a trial works: label, accounts and rules are as they should be. */
function goodHost(options: FakeCodeHostOptions = {}): FakeCodeHost {
  const host = new FakeCodeHost({ forgeId: "main", ...options });
  host.addLabel(host.addRepo(SLUG), "bot");
  host.addAccount({ id: "4000", login: "hail-bot[bot]", isBot: true });
  host.addAccount({ id: "1001", login: "alice", isBot: false });
  return host;
}

const ask = (
  host: FakeCodeHost,
  {
    repo = {},
    patch = {},
    probe = READABLE,
    mode = "shadow",
  }: { repo?: Raw; patch?: Raw; probe?: CloneProbe; mode?: "shadow" | "live" } = {},
): Promise<OnlineFindings> => {
  const guarded = guardWrites(host, () => mode, { log: new MemoryLogger() });
  const forges: ForgeRegistry = {
    defaultForgeId: "main",
    ids: () => ["main"],
    get: () => guarded,
  };
  const config = parseConfig(minimal({ repos: { [SLUG]: { mode: "shadow", ...repo } }, ...patch }));
  return trialFindings(config, forges, probe);
};
const texts = (issues: OnlineFindings["notes"]) =>
  issues.map(({ path, message }) => `${path}: ${message}`).join("\n");

describe("what the code host says about a trial", () => {
  it("doubts a check for the merge queue alone that never succeeded there", async () => {
    const repo = { checks: { queue_only: ["ran", "skipped", "absent"] } };
    const host = goodHost();
    const at = host.repoRef(SLUG);
    assert.match(texts((await ask(host, { repo })).warnings), /queue_only: has no effect/u);
    host.enableMergeQueue(at, "main");
    const tip = "c".repeat(40);
    host.setBranch(at, "main", tip);
    for (const [name, conclusion] of [
      ["ran", "success"],
      ["skipped", "skipped"],
    ] as const) {
      host.setCheck(at, tip, { name, status: "completed", conclusion, headSha: tip });
    }
    const said = texts((await ask(host, { repo })).warnings);
    assert.doesNotMatch(said, /queue_only\[0\]/u);
    assert.match(said, /queue_only\[1\]: did not succeed on the newest commit/u);
    assert.match(said, /queue_only\[2\]: did not succeed/u);
    host.fail("checks.atCommit", "forbidden");
    assert.match(texts((await ask(host, { repo })).warnings), /could not be compared .*forbidden/u);
  });

  it("finds nothing wrong with a repository that is set up, and only reads", async () => {
    const host = goodHost();
    const { problems, warnings, notes } = await ask(host);
    assert.deepEqual([problems, warnings], [[], []]);
    assert.match(texts(notes), /can be cloned without a credential/u);
    assert.match(texts(notes), /the rules of the default branch can be read; they require 0/u);
    assert.match(texts(notes), /the label "bot" exists/u);
    assert.deepEqual(host.writes(), []);
  });

  it("says when the repository is not shown, and asks nothing more about it", async () => {
    const host = new FakeCodeHost({ forgeId: "main" });
    const { problems, warnings, notes } = await ask(host);
    assert.equal(problems.length, 1);
    assert.match(texts(problems), /does not show this repository to Hail \(not_found\)/u);
    assert.deepEqual([warnings, notes], [[], []]);
  });

  it("blames no setting when the code host does not answer", async () => {
    for (const kind of ["transient", "rate_limited"] as const) {
      const host = goodHost();
      host.fail("repo.defaultBranch", new HostError(kind, "text of the host"));
      const { problems } = await ask(host);
      assert.equal(problems.length, 1, kind);
      assert.match(texts(problems), /did not answer .*Try again later/u);
      assert.doesNotMatch(texts(problems), /Check the name|text of the host/u);
    }
  });

  it("says when git cannot read it, and that the credential was withheld", async () => {
    const { problems } = await ask(goodHost(), { probe: () => Promise.resolve("refused") });
    assert.equal(problems.length, 1);
    assert.match(texts(problems), /cannot be cloned: the code host refused git/u);
    assert.match(texts(problems), /withheld outside live.*auth\.read_token/u);
  });

  it("says when the label is missing, or is spelled in another letter case", async () => {
    const missing = await ask(goodHost(), { repo: { consent: { mode: "label", label: "hail" } } });
    assert.match(texts(missing.problems), /has no label "hail", so nobody can opt/u);
    const other = await ask(goodHost(), { repo: { consent: { mode: "label", label: "Bot" } } });
    assert.match(texts(other.problems), /in other letter case than "Bot"/u);
    const command = await ask(goodHost(), { repo: { consent: { mode: "command" } } });
    assert.deepEqual(command.problems, []);
  });

  it("says whether the repository's own rules file is on the default branch", async () => {
    const repo = { instructions: { file: "AGENTS.md", max_size: "1KB" } };
    const about = async (text: string | null, failure?: HostError) => {
      const host = goodHost();
      const head = await host.repo.branchHead(REPO, "main");
      if (text !== null) host.setFile(REPO, head ?? "", "AGENTS.md", text);
      if (failure !== undefined) host.fail("repo.fileAt", failure);
      const { problems, warnings, notes } = await ask(host, { repo });
      assert.deepEqual(problems, []);
      return { warnings: texts(warnings), notes: texts(notes) };
    };
    const good = await about("Name every widget in lower case.");
    assert.equal(good.warnings, "");
    assert.match(good.notes, /instructions\.file: is on the default branch: 32 bytes/u);
    assert.match((await about(null)).warnings, /instructions\.file: is not on the default branch/u);
    assert.match((await about("x".repeat(1_025))).warnings, /larger than .*\(1KB\)/u);
    const refused = await about("x", new HostError("forbidden", "no", 403));
    assert.match(refused.warnings, /could not be read \(forbidden\)/u);
  });

  it("names an account id that is no account: of a maintainer, a reviewer and Hail itself", async () => {
    const host = new FakeCodeHost({ forgeId: "main" });
    host.addLabel(host.addRepo(SLUG), "bot");
    const { problems } = await ask(host, {
      repo: { external_review: { reviewers: ["second"] } },
      patch: { reviewers: { second: { type: "native-review", accounts: ["5005"] } } },
    });
    for (const [path, id] of [
      ["forges.main.bot_id", "4000"],
      ["reviewers.second.accounts", "5005"],
      [`repos["${SLUG}"].trust.maintainers`, "1001"],
    ] as const) {
      assert.ok(
        texts(problems).includes(`${path}: the code host has no account with the id ${id}`),
        texts(problems),
      );
    }
    assert.match(texts(problems), /names nobody whose pull request can be opted in/u);
  });

  it("warns about another login, and says when every maintainer is a bot", async () => {
    const renamed = goodHost();
    renamed.addAccount({ id: "1001", login: "mallory", isBot: false });
    const { warnings, problems } = await ask(renamed);
    assert.match(texts(warnings), /1001 has another login than the one written/u);
    assert.equal(texts(warnings).includes("mallory"), false);
    assert.deepEqual(problems, []);

    // The bot's own id is often the one that is wrong: the id of the App instead of its account.
    const forge = (login: string): Raw => {
      const { main } = minimal()["forges"] as { main: Raw };
      return { forges: { main: { ...main, bot_login: login } } };
    };
    const own = async (login: string) =>
      texts((await ask(goodHost(), { patch: forge(login) })).warnings);
    assert.equal(await own("Hail-Bot"), "", "with or without [bot]");
    assert.match(await own("other-bot"), /^forges\.main\.bot_id: the account 4000 has another/u);

    const bot = goodHost();
    bot.addAccount({ id: "1001", login: "alice", isBot: true });
    assert.match(texts((await ask(bot)).problems), /names nobody whose pull request/u);

    // One that only the configuration calls a bot, by its login.
    const { main } = minimal()["forges"] as { main: Raw };
    const foreign_bots = [{ id: "7007", login: "Alice" }];
    const listed = await ask(goodHost(), {
      patch: { forges: { main: { ...main, foreign_bots } } },
    });
    assert.match(texts(listed.problems), /names nobody whose pull request/u);
  });

  it("counts neither a team nor a role on the code host as an author whose work can be opted in", async () => {
    const authz = {
      roles: { maintainer: { teams: ["octo-org/core"] } },
      forge_permission: { enabled: true },
    };
    const host = goodHost();
    host.addAccount({ id: "1001", login: "alice", isBot: true });
    const { problems } = await ask(host, { repo: { authz } });
    assert.match(texts(problems), /names nobody whose pull request/u);
  });

  it("says what the gate says about rules that stop every merge", async () => {
    const bound = { mayBypass: false } as const;
    const parts = [{ rules: "rulesets", permission: "Metadata: read" }];
    const cases: [RequiredChecks, RegExp | null][] = [
      [{ checks: [], unread: { parts, mayBypass: null } }, /rulesets \(needs Metadata: read\)/u],
      [{ checks: [], unread: { parts, ...bound } }, null],
      [
        { checks: [], unread: null, unevaluated: [{ kind: "unknown", name: "\u001b[31mnew" }] },
        /1 rule\(s\) that Hail read and cannot evaluate/u,
      ],
      [
        {
          checks: [],
          unread: null,
          leftToHost: [{ rules: ["code_scanning"], mayBypass: null, confirmable: true }],
        },
        /rules for this branch that Hail does not check yet: `code_scanning`/u,
      ],
    ];
    for (const [rules, says] of cases) {
      const host = goodHost();
      host.setRequiredChecks(REPO, "main", rules);
      const { warnings, problems } = await ask(host);
      assert.deepEqual(problems, []);
      assert.equal(warnings.length, says === null ? 0 : 1);
      if (says === null) continue;
      assert.match(texts(warnings), /The gate refuses every merge into the default branch/u);
      assert.match(texts(warnings), says);
      assert.equal(texts(warnings).includes("\u001b"), false);
    }
  });

  it("warns when the merge queue could merge past Hail's check, where Hail publishes one", async () => {
    const main = {
      ...{ kind: "github", bot_id: "4000", webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" } },
      auth: { type: "app", app_id: 4242, private_key: "${env:HAIL_APP_KEY}" },
    };
    const terms = {
      ...{ approvals: 0, extraForBotAuthor: false, codeOwners: false, methods: null },
      ...{ queue: true, signed: false },
    };
    const about = async (publishes: boolean, onLast: { readonly queueOnLast?: true }) => {
      const host = goodHost();
      const asks = { ...terms, ...onLast };
      const source = { rules: [], terms: asks, mayBypass: false, confirmable: true };
      host.setRequiredChecks(REPO, "main", { checks: [], unread: null, leftToHost: [source] });
      const checks = publishes ? { publish: { enabled: true } } : {};
      const repo = { review: { internal: "required" }, checks };
      const { warnings } = await ask(host, { repo, patch: { forges: { main } } });
      return /Switch on "Only merge non-failing pull requests"/u.test(texts(warnings));
    };
    assert.equal(await about(true, { queueOnLast: true }), true);
    assert.equal(await about(true, {}), false);
    assert.equal(await about(false, { queueOnLast: true }), false);
  });

  it("reports a rule for signed commits where Hail would push, not one for the default branch", async () => {
    const terms = {
      ...{ approvals: 0, extraForBotAuthor: false, codeOwners: false, methods: null },
      ...{ queue: false, signed: true },
    };
    const source = { rules: [], terms, mayBypass: false, confirmable: true };
    const rules = { checks: [], unread: null, leftToHost: [source] };
    const about = async (branch: string, enabled: boolean) => {
      const host = goodHost();
      host.setRequiredChecks(REPO, branch, rules);
      const { problems } = await ask(host, {
        repo: {
          build: { enabled },
          fix: { enabled },
          sync: { policy: enabled ? "merge-base" : "never" },
        },
      });
      return /asks for signed commits/u.test(texts(problems));
    };
    assert.equal(await about("hail/issue-1", true), true);
    assert.equal(await about("main", true), false);
    assert.equal(await about("hail/issue-1", false), false);
  });

  it("says that a credential which may only read cannot know whether it may push", async () => {
    const host = goodHost();
    const pushUnknown = { checks: [], unread: null, pushUnknown: true } as const;
    host.setRequiredChecks(REPO, "main", pushUnknown);
    const shadow = await ask(host);
    assert.deepEqual([shadow.problems, shadow.warnings.length], [[], 1]);
    assert.match(texts(shadow.warnings), /may only read can push nowhere/u);
    assert.match(texts(shadow.warnings), /In shadow mode this stays an open condition/u);
    assert.match(texts(shadow.notes), /the rules of the default branch can be read/u);
    const live = await ask(host, { mode: "live" });
    assert.equal(live.warnings.length, 1);
    assert.match(texts(live.warnings), /The gate refuses every merge into the default branch/u);
    assert.match(texts(live.warnings), /may only read can push nowhere/u);
    for (const { warnings } of [shadow, live]) {
      assert.equal(texts(warnings).includes("restricted pushes"), false);
    }
  });

  it("warns about what it could not ask, without the text of the code host", async () => {
    const host = goodHost();
    for (const op of ["checks.requiredFor", "labels.find", "identity.account"] as const) {
      host.fail(op, new HostError("transient", "text of the host"));
    }
    const { warnings, problems } = await ask(host);
    assert.deepEqual(problems, []);
    assert.ok(warnings.length >= 3, texts(warnings));
    assert.match(texts(warnings), /\(transient\)/u);
    assert.equal(texts(warnings).includes("text of the host"), false);
  });

  it("asks nothing about a repository that is off", async () => {
    const host = goodHost();
    const found = await ask(host, { repo: { mode: "off" } });
    assert.deepEqual(found, { problems: [], warnings: [], notes: [] });
    assert.deepEqual(host.calls, []);
  });

  it("checks each listed bot author: missing, not a bot, a different login, or unreadable", async () => {
    const authors = [{ id: "9001", login: "builder-bot[bot]" }];
    const repo = { trust: { bot_authors: authors } };
    const ready = goodHost();
    ready.addAccount({ id: "9001", login: "builder-bot[bot]", isBot: true });
    assert.deepEqual((await ask(ready, { repo })).problems, []);

    const person = goodHost();
    person.addAccount({ id: "9001", login: "bob", isBot: false });
    assert.match(texts((await ask(person, { repo })).problems), /the account 9001 is not a bot/u);

    const renamed = goodHost();
    renamed.addAccount({ id: "9001", login: "other-bot[bot]", isBot: true });
    const differ = await ask(renamed, { repo });
    assert.match(texts(differ.problems), /another login/u);
    assert.equal(differ.warnings.length, 0);

    assert.match(texts((await ask(goodHost(), { repo })).problems), /no account with the id 9001/u);

    const unread = goodHost();
    unread.addAccount({ id: "9001", login: "builder-bot[bot]", isBot: true });
    unread.fail("identity.account", new HostError("transient", "text of the host"));
    const failed = await ask(unread, { repo });
    assert.match(texts(failed.warnings), /could not look up the account 9001/u);
    assert.equal(texts(failed.warnings).includes("text of the host"), false);
  });
});

describe("hail config check --online", () => {
  const API = "https://api.github.com";
  const TOKEN = "invented-bot-value";
  const text = JSON.stringify(
    minimal({
      secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
      routing: { instance_id: "trial" },
      workspace: { root: "/no-such-w", host_root: "/no-such-h", accept_detection_only: true },
      repos: { [SLUG]: { mode: "shadow", fix: { enabled: false } } },
      forges: {
        main: {
          ...{ kind: "github", auth: { type: "token", token: "${secret:bot}" }, bot_id: "4000" },
          ...{ webhook: { enabled: false }, polling: { enabled: true } },
        },
      },
    }),
  );
  const ROUTES = {
    [`GET ${API}/repos/${SLUG}`]: { id: 11, full_name: SLUG, default_branch: "main" },
    [`GET ${API}/repos/${SLUG}/branches/main`]: { protected: false },
    [`GET ${API}/repos/${SLUG}/rules/branches/main?per_page=100`]: [],
    [`GET ${API}/repos/${SLUG}/labels/bot`]: { name: "bot" },
    [`GET ${API}/user/4000`]: { id: 4000, login: "hail-bot", type: "User" },
    [`GET ${API}/user/1001`]: { id: 1001, login: "alice", type: "User" },
  };
  async function check(argv: readonly string[], env: Record<string, string>, routes: Raw = ROUTES) {
    const net = memoryFetch(routes);
    const cloned: unknown[] = [];
    const { context, out, err } = testContext({
      ...{ env, fetch: net.fetch },
      probeClone: (remote) => {
        cloned.push(remote);
        return Promise.resolve("readable");
      },
      files: new FakeConfigFiles({ "hail.yaml": text }),
    });
    const code = await runCli(["config", "check", "hail.yaml", ...argv], context);
    return { code, out: out(), err: err(), seen: net.seen, cloned };
  }
  const env = { HAIL_BOT_CREDENTIAL: TOKEN };

  it("reads with the configured credential, prints no value of it and exits 0", async () => {
    const result = await check(["--online"], env);
    assert.equal(result.code, EXIT_OK, result.err + result.out);
    assert.match(result.out, /asked the code hosts: nothing found that keeps Hail from working/u);
    assert.ok(result.seen.every((request) => request.method === "GET"));
    assert.deepEqual(result.cloned, [{ url: `https://github.com/${SLUG}.git` }]);
    assert.equal((result.out + result.err).includes(TOKEN), false);
  });

  it("exits 1 when a trial could not work", async () => {
    const routes = Object.fromEntries(
      Object.entries(ROUTES).filter(([route]) => !route.endsWith("/labels/bot")),
    );
    const result = await check(["--online"], env, routes);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.out, /Hail could not work like this\nproblems \(1\):\n.*no label "bot"/u);
  });

  it("looks at this machine with --here, without the network", async () => {
    const result = await check(["--here"], {});
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.out, /looked at this machine: Hail could not work like this/u);
    assert.match(result.out, /workspace\.root: the directory does not exist/u);
    assert.deepEqual([result.seen, result.cloned], [[], []]);
  });

  it("uses no network and no secret without the flag, and says how one is missing with it", async () => {
    const offline = await check([], {});
    assert.equal(offline.code, EXIT_OK, offline.out);
    assert.deepEqual([offline.seen, offline.cloned], [[], []]);
    const missing = await check(["--online"], {});
    assert.equal(missing.code, EXIT_FAILURE);
    assert.match(missing.err, /config check --online/u);
  });
});
