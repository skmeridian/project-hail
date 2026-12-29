import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { toTrustPolicy } from "../../../src/cli/compose/access.js";
import {
  toAgentRepoSettings,
  toCheckLogSettings,
  toFixSettings,
  toBuildSettings,
  toPlanSettings,
} from "../../../src/cli/compose/agentSettings.js";
import {
  commitIdentity,
  instructionsOf,
  readInstructions,
} from "../../../src/cli/compose/agentStep.js";
import { breakerToOpen, failedReturns } from "../../../src/cli/compose/exhaustion.js";
import { agentKeyValues, composeRunners } from "../../../src/cli/compose/runners.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import type { BreakerRecord, VerdictRecord } from "../../../src/core/types.js";
import type { Actor, CodeHost, PullRequest, ReviewThread } from "../../../src/forge/types.js";
import { SecretValueRegistry } from "../../../src/secrets/index.js";
import type { ProcessHost } from "../../../src/runners/types.js";
import { bundledAdapterNames } from "../../../src/runners/adapters/index.js";
import { minimal, widgets } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const processHost: ProcessHost = {
  spawn: () => {
    throw new Error("no process is started while composing");
  },
  killTree: () => Promise.resolve(false),
  isAlive: () => false,
};
const SPEC = {
  command: "example-agent",
  prompt: { via: "stdin" },
  args: [["run"]],
  profiles: { "read-only": { enforcement: "sandboxed" } },
  auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
  output: { format: "text", final: { from: ["stdout"] } },
};
const withAgent = (agent: Raw = {}, rest: Raw = {}): HailConfig =>
  parseConfig({
    ...minimal(),
    agents: {
      helper: {
        type: "cli",
        adapter: "example.json",
        auth: { mode: "api-key", api_key_env: ["EXAMPLE_AGENT_KEY"] },
        timeout: "10m",
        ...agent,
      },
    },
    ...rest,
  });
const compose = (config: HailConfig, text = JSON.stringify(SPEC)) =>
  composeRunners(config, {
    configDir: "config",
    platform: process.platform,
    files: { readText: () => Promise.resolve(text) },
    processHost,
  });

describe("composeRunners", () => {
  it("builds an agent from an adapter file with its own auth and limits", async () => {
    const runners = await compose(withAgent());
    assert.deepEqual(runners.registry.ids(), ["helper"]);
    assert.equal(runners.authOf("helper").mode, "api-key");
    assert.equal(runners.limitsOf("helper").timeoutMs, 600_000);
    assert.throws(() => runners.authOf("other"), /not configured/u);
  });

  it("builds an agent from every bundled adapter, without reading a file", async () => {
    const names = bundledAdapterNames();
    assert.ok(names.length > 0);
    for (const adapter of names) {
      const runners = await composeRunners(withAgent({ adapter, auth: { mode: "api-key" } }), {
        configDir: "config",
        platform: process.platform,
        files: { readText: () => Promise.reject(new Error("no file is read")) },
        processHost,
      });
      assert.deepEqual(runners.registry.ids(), ["helper"], adapter);
    }
  });

  it("builds a direct agent for each model API", async () => {
    for (const api of ["openai-compatible", "anthropic-messages"]) {
      const helper = {
        ...{ type: "direct", api, base_url: "http://localhost:8080/v1", local: true },
        ...{ model: "example-model", mode: "single-shot" },
      };
      const runners = await compose(withAgent({}, { agents: { helper } }));
      assert.deepEqual(runners.registry.ids(), ["helper"], api);
    }
  });

  it("builds an agent from the example adapter file", async () => {
    const file = new URL("../../../examples/adapters/grok.yaml", import.meta.url);
    const text = await readFile(file, "utf8");
    const runners = await compose(withAgent({ auth: { mode: "api-key" } }), text);
    assert.deepEqual(runners.registry.ids(), ["helper"]);
  });

  for (const [what, agent, problem] of [
    ["extra arguments", { extra_args: ["--anything"] }, /extra_args/u],
    ["an output limit", { max_output_tokens: 1000 }, /max_output_tokens/u],
    ["an auth mode the adapter lacks", { auth: { mode: "subscription" } }, /auth mode/u],
    ["a HAIL_ variable", { env_passthrough: ["HAIL_DATABASE_URL"] }, /HAIL_DATABASE_URL/u],
  ] as const) {
    it(`refuses ${what}`, async () => {
      await assert.rejects(async () => compose(withAgent(agent)), problem);
    });
  }

  it("refuses an adapter file whose program is a relative path", async () => {
    for (const command of ["./agent", "tools/agent", "tools\\agent", "\\agent", "C:agent"]) {
      const text = JSON.stringify({ ...SPEC, command });
      await assert.rejects(compose(withAgent(), text), /name on PATH or a full path/u, command);
    }
  });

  for (const [how, reference, secrets] of [
    ["directly", "${env:WIDGET_FORGE_SECRET}", {}],
    ["through a declared secret", "${secret:forge}", { forge: "env:WIDGET_FORGE_SECRET" }],
  ] as const) {
    it(`refuses an agent given the variable a forge names ${how}, in any case`, async () => {
      const main = { kind: "github", bot_id: "4000", auth: { type: "token", token: reference } };
      const rest = {
        secrets,
        forges: { main: { ...main, webhook: { secret: "${env:WIDGET_HOOK_SECRET}" } } },
      };
      const leaking = withAgent({ env_passthrough: ["widget_forge_secret"] }, rest);
      await assert.rejects(compose(leaking), /widget_forge_secret/u);
      await compose(withAgent({}, rest));
    });
  }

  it("puts the sign-in token an adapter declares into redaction, and refuses a forge's as one", async () => {
    const auth = { mode: "subscription" };
    const claude = withAgent({ adapter: "claude-code", auth });
    const { tokenEnv } = await compose(claude);
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "invented-sign-in", OTHER_TOKEN: "invented-other" };
    assert.deepEqual(agentKeyValues(claude, env, tokenEnv), ["invented-sign-in"]);
    assert.deepEqual((await compose(withAgent({ adapter: "codex", auth }))).tokenEnv, []);

    const token = "${env:WIDGET_FORGE_SECRET}";
    const main = { kind: "github", bot_id: "4000", auth: { type: "token", token } };
    const forges = { main: { ...main, webhook: { secret: "${env:WIDGET_HOOK_SECRET}" } } };
    const greedy = { ...SPEC.auth, subscription: { token_env: "WIDGET_FORGE_SECRET" } };
    const spec = JSON.stringify({ ...SPEC, auth: greedy });
    await assert.rejects(compose(withAgent({ auth }, { forges }), spec), /WIDGET_FORGE_SECRET/u);
  });

  it("refuses an adapter file that is not a specification", async () => {
    await assert.rejects(compose(withAgent(), "[]"), /adapter specification/u);
  });
});

describe("the exhaustion policy's breaker", () => {
  const at = (minutes: number): Date => new Date(Date.UTC(2026, 0, 1, 0, minutes));
  const event = { kind: "provider", runner: "helper", reason: "usage-exhausted" } as const;
  const paused = (detail: BreakerRecord["detail"] = {}): BreakerRecord => ({
    ...{ scope: "runner", scopeId: "helper", reason: "usage-exhausted", detail },
    ...{ openedAt: at(0), until: at(10), nextProbeAt: null },
  });
  type Decision = Parameters<typeof breakerToOpen>[1];

  it("ends a pause at the time a probe was due, because nothing probes", () => {
    const breaker = { ...paused(), until: null, nextProbeAt: at(5) };
    const opened = breakerToOpen(event, { breaker } as unknown as Decision);
    assert.deepEqual([opened.until, opened.nextProbeAt], [at(5), null]);
  });

  it("pauses the runner until a person acts when the policy only says stop", () => {
    const opened = breakerToOpen(event, { breaker: null } as unknown as Decision);
    assert.deepEqual([opened.scopeId, opened.until, opened.nextProbeAt], ["helper", null, null]);
  });

  it("counts a failure soon after a pause as a failed return, and a later one from zero", () => {
    assert.equal(failedReturns(null, at(0)), 0);
    assert.equal(failedReturns(paused(), at(9)), 0, "still paused");
    assert.equal(failedReturns(paused(), at(12)), 1);
    assert.equal(failedReturns(paused(), at(30)), 0);
  });
});

describe("settings and instructions", () => {
  it("maps the review role, and a repository without one keeps the settings its fixer needs", () => {
    const config = parseConfig(minimal());
    const repo = widgets(minimal());
    const settings = toAgentRepoSettings(config, repo, "template");
    assert.equal(settings.review?.assignment.profile, "read-only");
    assert.deepEqual(settings.fixSeverities, ["BLOCKER", "MAJOR"]);
    const without = toAgentRepoSettings(config, { ...repo, roles: {} }, "template");
    assert.deepEqual(without, { ...settings, review: null });
    assert.equal(settings.distinctFromFixer, "require");
    const review = { ...repo.review, distinct_from_fixer: "prefer" } as const;
    const prefer = toAgentRepoSettings(config, { ...repo, review }, "template");
    assert.equal(prefer.distinctFromFixer, "prefer");
  });

  it("maps the planner's role only where building is on, and falls back to the reviewer's agents", () => {
    const config = parseConfig(minimal());
    const repo = widgets(minimal());
    const planner = (over: Partial<typeof repo>) =>
      toPlanSettings(config, { ...repo, ...over }, "template")?.assignment;
    assert.equal(planner({}), undefined, "building is off unless switched on");
    const build = { ...repo.build, enabled: true };
    const { review } = repo.roles;
    assert.ok(review);
    const fallback = planner({ build });
    assert.deepEqual(
      [fallback?.role, fallback?.profile, fallback?.runners],
      ["plan", "read-only", review.agents],
    );
    const when = [{ labels: ["P0"], model: "strong", effort: "high" as const }];
    const own = planner({ build, roles: { plan: { ...review, model: "small", when } } });
    assert.deepEqual([own?.model, own?.when], ["small", when]);
    assert.equal(planner({ build, roles: {} }), undefined);
  });

  it("maps the build section with the limits and paths that bind a plan", () => {
    const repo = widgets(minimal());
    const order = { ...repo.build.order, top: "now" };
    const settings = toBuildSettings({
      ...repo,
      build: { ...repo.build, max_open_prs: 2, unread_wait: "90m", max_share: 0.4, order },
    });
    assert.deepEqual(
      [settings.enabled, settings.maxOpenPrs, settings.unreadWaitMs, settings.order.topLabel],
      [false, 2, 90 * 60_000, "now"],
    );
    assert.deepEqual(settings.protectedPaths, repo.fix.protected_paths);
    assert.deepEqual(
      [settings.rules.maxChangedLines, settings.rules.maxFiles, settings.rules.maxShare],
      [repo.limits.pr.max_changed_lines.max, repo.limits.pr.max_files.max, 0.4],
    );
    assert.equal("topLabel" in toBuildSettings(repo).order, false);
  });

  it("hands a check's log on within the configured limit, without the known credentials", () => {
    const registry = new SecretValueRegistry();
    registry.register("an invented value");
    const repo = widgets(minimal());
    assert.equal(toCheckLogSettings(repo, registry).maxBytes, 32 * 1024);
    const checks = { ...repo.checks, failure_log_limit: "8KB" };
    const settings = toCheckLogSettings({ ...repo, checks }, registry);
    assert.equal(settings.maxBytes, 8 * 1024);
    assert.deepEqual(settings.locateSecrets("x an invented value"), [{ start: 2, end: 19 }]);
  });

  it("maps the fix role, and gives a repository that wants no fixer no settings", () => {
    const config = parseConfig(minimal());
    const repo = widgets(minimal());
    const failingChecks = () => Promise.resolve([{ name: "unit" }]);
    const registry = new SecretValueRegistry();
    registry.register("invented-known-value");
    const reads = { failingChecks, registry };
    const settings = toFixSettings(config, repo, "template", "decider", reads);
    assert.equal(settings?.fix.assignment.profile, "workspace-write");
    assert.equal(settings?.decideFirst.enabled, false);
    assert.deepEqual(settings?.decideFirst.models, []);
    assert.equal(settings?.decideFirst.timeoutMs, 10 * 60_000);
    assert.equal(settings?.decideFirst.template, "decider");
    const off = { ...repo, fix: { ...repo.fix, enabled: false } };
    assert.equal(toFixSettings(config, off, "template", "decider", reads), null);

    const thread = (id: string | null) =>
      settings.mayResolveThread({
        author: id === null ? null : { id, login: "someone", isBot: true },
      } as ReviewThread);
    assert.deepEqual(["4000", "5000", null].map(thread), [true, false, false]);

    assert.equal(settings.checkLog.locateSecrets("say invented-known-value").length, 1);

    const env = "diff --git a/.env b/.env\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+A=b\n";
    assert.equal(settings.scanPush(env).push, false);
  });

  it("takes Spec lines only from a body whose last editor may instruct", () => {
    const config = parseConfig(minimal());
    const repo = widgets(minimal());
    const maintainer = config.repos["octo-org/widgets"]?.trust.maintainers[0];
    assert.ok(maintainer !== undefined);
    const trusted = { id: maintainer.id, login: "alice", isBot: false };
    const pull = new FakeCodeHost().addPr({
      author: trusted,
      body: "Spec: Keep the widget small",
    });
    const lines = (editor: typeof trusted | null | undefined): [number, string | undefined] => {
      const read: PullRequest = { ...pull };
      if (editor === undefined) delete (read as { bodyLastEditor?: unknown }).bodyLastEditor;
      else Object.assign(read, { bodyLastEditor: editor });
      const revisions = [{ body: pull.body, editor: editor ?? trusted }];
      const { specLines, ignoredSpecLines } = instructionsOf(config, repo, read, null, revisions);
      return [specLines.length, ignoredSpecLines?.reason];
    };
    assert.deepEqual(lines(trusted), [1, undefined]);
    const stranger = { id: "9999", login: "mallory", isBot: false };
    assert.deepEqual(lines(stranger), [0, "last-editor-not-trusted"]);
    assert.deepEqual(lines(undefined), [0, "last-editor-unknown"]);
  });

  describe("the last editor, asked for once", () => {
    const config = parseConfig(minimal());
    const repo = widgets(minimal());
    const maintainer = repo.authz.roles.maintainer.users[0];
    const [self] = toTrustPolicy(config, repo).selfAccounts;
    const author: Actor = { id: maintainer?.id ?? "", login: "alice", isBot: false };
    const read = async (
      editor: Actor | null | undefined,
      recorded: readonly (readonly string[] | undefined)[] = [],
      before = "Adds a widget.",
    ) => {
      const body = "Spec: Written by the last editor";
      const pull: PullRequest = { ...new FakeCodeHost().addPr({ author, body }) };
      delete (pull as { bodyLastEditor?: unknown }).bodyLastEditor;
      let asked = 0;
      const revisions = [
        { body, editor: editor ?? author },
        { body: before, editor: STRANGER },
      ];
      const bodyHistory = () => ((asked += 1), Promise.resolve({ editor, revisions }));
      const history = recorded.map((specLines) => ({ specLines })) as VerdictRecord[];
      const instructions = await readInstructions(config, repo, pull, {
        host: { editHistory: { bodyHistory } as unknown as NonNullable<CodeHost["editHistory"]> },
        history: () => Promise.resolve(history),
        defaultForgeId: "github",
      });
      assert.equal(asked, 1);
      return instructions;
    };
    const STRANGER: Actor = { id: "9999", login: "mallory", isBot: false };
    const hail: Actor = { id: self?.id ?? "", login: self?.login ?? "", isBot: true };

    it("uses the text when its last editor is trusted", async () => {
      assert.deepEqual(await read(null), { specLines: ["Written by the last editor"] });
      assert.deepEqual(await read(author), { specLines: ["Written by the last editor"] });
    });

    it("uses no line that somebody else had brought in", async () => {
      const ignoredSpecLines = { count: 1, reason: "line-not-trusted" };
      const text = "Spec: Written by the last editor\nTypo.";
      assert.deepEqual(await read(author, [], text), { specLines: [], ignoredSpecLines });
    });

    it("keeps the recorded lines, and adds none, when Hail edited the body", async () => {
      const kept = await read(hail, [["Old"], ["Keep it small"], undefined]);
      assert.deepEqual(kept, { specLines: ["Keep it small"] });
      for (const recorded of [[], [["Keep it small"], []]]) {
        const ignoredSpecLines = { count: 1, reason: "edited-by-hail" };
        assert.deepEqual(await read(hail, recorded), { specLines: [], ignoredSpecLines });
      }
    });

    it("keeps nothing when another app edited the body", async () => {
      const app: Actor = { id: "777", login: "helper[bot]", isBot: true };
      const ignoredSpecLines = { count: 1, reason: "last-editor-not-trusted" };
      assert.deepEqual(await read(app, [["Keep it small"]]), { specLines: [], ignoredSpecLines });
    });
  });

  it("commits under an address that cannot exist", () => {
    assert.match(commitIdentity(parseConfig(minimal())).email, /@bot\.invalid$/u);
  });
});
