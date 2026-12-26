import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError } from "../../../src/core/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { pausedNotice } from "../../../src/pipeline/handlers/pausedNotice.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { bundled } from "../../runners/adapters/support.js";
import { answer, fakeRunner, THREAD, world } from "./support.js";
import type { World } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const F1: Finding = {
  id: "F1",
  severity: "MAJOR",
  title: "Off by one",
  body: "Fix it.",
  file: "src/widget.ts",
};
const BOTH = {
  ...{
    runners: [fakeRunner("alpha"), fakeRunner("beta")],
    roleRunners: ["alpha"],
    failover: ["beta"],
  },
};
const review = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const waits = (w: World, run = review) => assert.rejects(run(w), RunnersPausedError);
const pause = (w: World, scopeId: string, until: Date | null = null) =>
  w.breakers.open({
    ...{ scope: "runner", scopeId, reason: "auth", until, nextProbeAt: null, detail: {} },
  });
const pass = answer((request) => ({
  ...{ verdict: "pass", head: request.headSha, summary: "Read.", findings: [] },
}));

test("a wait only a person can end is announced once per head, with the agent, cause and command", async () => {
  const w = world();
  await pause(w, "alpha");
  await waits(w);
  await waits(w);
  assert.equal(w.posted().length, 1);
  const [text = ""] = w.posted();
  assert.match(text, /runner:alpha is paused since/u);
  assert.match(text, /signed out or its key was refused/u);
  assert.match(text, /`hail breaker clear runner:alpha` where Hail runs\. Work resumes by itself/u);

  w.host.pushHead(w.pr, "9".repeat(40));
  await waits(w);
  assert.equal(w.posted().length, 2, "a new head is told once too");
});

test("a signed-out agent's notice names its tool's own command", () => {
  const breaker = (scopeId: string, reason: "auth" | "outdated") => ({
    ...{ scope: "runner" as const, scopeId, reason, detail: {}, until: null, nextProbeAt: null },
    openedAt: new Date(Date.UTC(2026, 0, 1)),
  });
  const actions = (held: ReturnType<typeof breaker>[], mode: "subscription" | "api-key") =>
    pausedNotice(THREAD, "9".repeat(40), held, (id) => {
      const help = bundled(id).signIn?.[mode];
      return { key: mode === "api-key", ...(help === undefined ? {} : { help }) };
    }).actions;

  const [codex = "", codexNext = ""] = actions([breaker("codex", "auth")], "subscription");
  assert.match(codex, /run `codex login` on the machine where Hail runs it/u);
  assert.match(codexNext, /`hail breaker clear runner:codex`/u);
  const [claude = ""] = actions([breaker("claude-code", "auth")], "subscription");
  assert.match(claude, /`claude auth login`.*a token, make a new one with `claude setup-token`/u);
  assert.match(actions([breaker("aider", "auth")], "subscription")[0] ?? "", /^Sign aider in/u);
  assert.equal(actions([breaker("codex", "auth")], "api-key")[0], "Give codex a valid API key.");
  assert.match(actions([breaker("codex", "outdated")], "subscription")[0] ?? "", /^Fix the cause/u);
});

test("the posted notice asks the agent's own settings", async () => {
  const signIn = { subscription: { command: "example-agent login" } };
  const w = world({ runners: [{ ...fakeRunner("alpha"), signIn }], authMode: "subscription" });
  await pause(w, "alpha");
  await waits(w);
  assert.match(w.posted()[0] ?? "", /Sign alpha in again: run `example-agent login`/u);
});

test("a review and a fix that wait at one head share the notice, whoever else is paused meanwhile", async () => {
  const w = world(BOTH);
  await pause(w, "alpha");
  await pause(w, "beta");
  await waits(w);
  assert.match(w.posted()[0] ?? "", /clear runner:alpha.* or .*clear runner:beta/u);
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
    detail: { ...verdictDetail("Problems found.", [F1], false), ...ON_MAIN },
  });
  await waits(w, (one) => createFixHandler(one.deps)(one.context("run.fixer")));
  assert.equal(w.posted().length, 1);
});

test("it is not a stop: once the agent is resumed the same head is reviewed", async () => {
  const w = world();
  await pause(w, "alpha");
  await waits(w);
  assert.equal(await w.effects.get(THREAD, TERMINAL_NOTICE_EFFECT, w.head()), null);
  await w.breakers.close("runner", "alpha", "mona");
  w.agents.script(pass);
  assert.equal((await review(w)).reason, "review-pass");
});

test("nothing is said while a pause ends by itself or another agent can work", async () => {
  const w = world(BOTH);
  await pause(w, "alpha");
  await pause(w, "beta", new Date(w.clock.now().getTime() + 60_000));
  await waits(w);
  assert.deepEqual(w.posted(), []);

  const other = world(BOTH);
  await pause(other, "alpha");
  other.agents.script(pass);
  await review(other);
  assert.ok(!other.posted().some((text) => text.includes("breaker clear")));
});

test("a wider pause is named in the form the command takes", async () => {
  for (const [scope, scopeId, name] of [
    ["global", "", "global"],
    ["repo", "octo-org/widgets", "repo:octo-org/widgets"],
    ["thread", THREAD, `thread:${THREAD}`],
  ] as const) {
    const w = world();
    const manual = { reason: "manual", until: null, nextProbeAt: null, detail: {} };
    // A pause of a repository is opened through a pull request of it.
    const at = { scopeId, ...manual };
    await w.breakers.open(
      scope === "repo" ? { ...at, scope, threadKey: THREAD } : { ...at, scope },
    );
    await waits(w);
    assert.ok(w.posted()[0]?.includes(`\`hail breaker clear ${name}\``), name);
  }
});

test("a probe that is due and was never made is announced; one still ahead is not", async () => {
  const w = world();
  const due = new Date(w.clock.now().getTime() + 60_000);
  const probe = { reason: "usage-exhausted", until: null, nextProbeAt: due, detail: {} };
  await w.breakers.open({ scope: "runner", scopeId: "alpha", ...probe });
  await waits(w);
  assert.deepEqual(w.posted(), []);
  w.clock.advance(120_000);
  await waits(w);
  assert.equal(w.posted().length, 1);
});

test("shadow mode posts nothing, and a post that fails leaves the job waiting", async () => {
  const shadow = world();
  shadow.harness.mode = "shadow";
  await pause(shadow, "alpha");
  await waits(shadow);
  assert.deepEqual(shadow.posted(), []);

  const w = world();
  await pause(w, "alpha");
  w.host.fail("comments.post", "transient", { times: 1 });
  await waits(w);
  assert.ok(w.log.names().includes("notice.waiting-failed"));
  await waits(w);
  w.harness.clock.advance(45_000);
  await waits(w);
  assert.equal(w.posted().length, 1, "tried again once it surely did not arrive");
});

test("the configured people are mentioned once at a head, and nobody in shadow mode", async () => {
  const w = world({ mentions: { people: ["carol"], teams: [] } });
  w.harness.mode = "shadow";
  await pause(w, "alpha");
  await waits(w);
  assert.deepEqual(w.posted(), []);

  w.harness.mode = "live";
  await waits(w);
  await waits(w);
  const mentions = w.posted().flatMap((text) => text.match(/@carol/gu) ?? []);
  assert.deepEqual(mentions, ["@carol"]);
});
