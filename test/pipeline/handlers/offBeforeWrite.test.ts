import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { JOB_KINDS, RunnersPausedError, TransientError } from "../../../src/core/types.js";
import type { JobKind } from "../../../src/core/types.js";
import type { NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { noteAnswer } from "../../../src/pipeline/handlers/commandTime.js";
import {
  FIX_ANSWER_EFFECT,
  FIX_ANSWER_ENDED_EFFECT,
} from "../../../src/pipeline/handlers/fixRecovery.js";
import { stopIfOff } from "../../../src/pipeline/handlers/post.js";
import { registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB, MONA } from "./harness.js";
import { THREAD, answer, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

const REVIEW = "run.internal-review" satisfies JobKind;

interface FindingSeed {
  readonly severity: "BLOCKER" | "MAJOR" | "MINOR";
  readonly title: string;
  readonly category?: string;
}

const BUG: FindingSeed = { severity: "MAJOR", title: "Off by one", category: "correctness" };

function review(verdict: "pass" | "changes", findings: readonly FindingSeed[] = []): ScriptedStep {
  return answer((request: NoncedRunRequest) => ({
    verdict,
    head: request.headSha,
    summary: verdict === "pass" ? "Looks right." : "Problems found.",
    findings: findings.map((finding, index) => ({
      id: `F${String(index + 1)}`,
      body: "Explained here.",
      file: "src/widget.ts",
      line: 2,
      ...finding,
    })),
  }));
}

const pass = review("pass");
const changes = review("changes", [BUG]);

/** The label's opt-in is on record, the way the router writes it before a review runs. */
async function opened(): Promise<World> {
  const w = world();
  await w.harness.run(w.harness.jobFor("pr.labeled", w.pr));
  await w.harness.store.supersedeQueued(THREAD, "test");
  return w;
}

const run = async (w: World, kind: JobKind = REVIEW): Promise<OutcomeWithFollowUps> => {
  const handler = registerHandlers(w.deps).get(kind);
  assert.ok(handler);
  return handler(w.context(kind));
};

const offAnswer = (bodies: readonly string[]): string | undefined =>
  bodies.find((body) => body.startsWith("Hail is off on this pull request"));

const noFixer = (outcome: OutcomeWithFollowUps): void => {
  assert.equal(
    (outcome.followUps ?? []).some((job) => job.kind === "run.fixer"),
    false,
  );
};

/** The role of an account that is not on the list comes from the code host. */
function roleOnHost(w: World): void {
  const { settings } = w.harness;
  assert.ok(settings);
  const { authz } = settings;
  const forgePermission = {
    ...({ admin: "maintainer", maintain: "maintainer", write: "none" } as const),
    ...({ triage: "none", read: "none", none: "none" } as const),
  };
  w.harness.settings = {
    ...settings,
    authz: { ...authz, sources: { ...authz.sources, forgePermission } },
  };
}

describe("an off that arrives before a post", () => {
  it("posts nothing and starts no fixer when it is written during the review", async () => {
    const w = await opened();
    w.agents.script(async (runner, request) => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
      return changes(runner, request);
    });
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    const bodies = w.posted();
    assert.match(offAnswer(bodies) ?? "", /^Hail is off on this pull request, stopped by `mona`/u);
    assert.equal(bodies.length, 1);
    assert.equal(w.agents.calls.length, 1);
    noFixer(outcome);
  });

  it("posts nothing when it is written while the post waits for its turn", async () => {
    const w = await opened();
    w.agents.script(changes);
    w.host.whileWaiting("comments.post", () => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    });
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    const bodies = w.posted();
    assert.match(offAnswer(bodies) ?? "", /^Hail is off on this pull request, stopped by `mona`/u);
    assert.equal(bodies.length, 1);
    noFixer(outcome);
  });

  it("posts the review when the account may not stop Hail", async () => {
    const w = await opened();
    w.agents.script(async (runner, request) => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, BOB, "bot:off");
      return pass(runner, request);
    });
    const outcome = await run(w);
    assert.equal(outcome.reason, "review-pass");
    assert.match(w.posted()[0] ?? "", /passed/u);
    assert.equal(offAnswer(w.posted()), undefined);
  });

  it("comes back, and posts nothing, when the author's role cannot be read", async () => {
    const w = await opened();
    roleOnHost(w);
    w.agents.script(changes);
    w.host.whileWaiting("comments.post", () => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, BOB, "bot:off");
      w.harness.permissions.failTransiently();
    });
    await assert.rejects(run(w), RunnersPausedError);
    assert.deepEqual(w.posted(), []);
    assert.equal(w.verdicts.rows.length, 1);
  });

  it("posts the review when a later on has answered the off", async () => {
    const w = await opened();
    w.clock.advance(1_000);
    w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    w.clock.advance(1_000);
    const on = w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:on");
    await noteAnswer(w.deps, THREAD, "on", new Date(on.createdAt));
    w.agents.script(pass);
    assert.equal((await run(w)).reason, "review-pass");
    assert.match(w.posted()[0] ?? "", /passed/u);
  });

  it("does not start the agent when the off is already in the comments", async () => {
    const w = await opened();
    w.clock.advance(1_000);
    w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    w.agents.script(changes);
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    assert.equal(w.agents.calls.length, 0);
    assert.match(
      offAnswer(w.posted()) ?? "",
      /^Hail is off on this pull request, stopped by `mona`/u,
    );
    assert.equal(w.posted().length, 1);
    noFixer(outcome);
  });

  it("comes back, and posts nothing, when the comments cannot be read", async () => {
    const w = await opened();
    w.agents.script(pass);
    w.host.whileWaiting("comments.post", () => {
      w.host.fail("comments.list", "transient", { times: 1 });
    });
    await assert.rejects(run(w), TransientError);
    assert.deepEqual(w.posted(), []);
  });

  it("comes back before the agent starts when the comments cannot be read", async () => {
    const w = await opened();
    w.host.fail("comments.list", "transient", { times: 1 });
    w.agents.script(pass);
    await assert.rejects(run(w), TransientError);
    assert.equal(w.agents.calls.length, 0);
    assert.deepEqual(w.posted(), []);
  });
});

describe("an off under consent by command", () => {
  async function byCommand(): Promise<World> {
    const w = world();
    const { settings } = w.harness;
    assert.ok(settings);
    w.harness.settings = {
      ...settings,
      consent: { mode: "command", on: "bot:on", off: "bot:off" },
    };
    const on = w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:on");
    await w.harness.run(
      w.harness.jobFor("comment", w.pr, { commentId: on.id, authorId: MONA.id ?? "" }),
    );
    await w.harness.store.supersedeQueued(THREAD, "test");
    return w;
  }

  it("posts nothing and starts no fixer when an off has not been handled", async () => {
    const w = await byCommand();
    w.agents.script(async (runner, request) => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
      return changes(runner, request);
    });
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    assert.match(
      offAnswer(w.posted()) ?? "",
      /^Hail is off on this pull request, stopped by `mona`/u,
    );
    assert.equal(w.posted().length, 1);
    noFixer(outcome);
  });

  it("posts the review when a later on is already in the comments", async () => {
    const w = await byCommand();
    w.clock.advance(1_000);
    w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    w.clock.advance(1_000);
    w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:on");
    w.agents.script(pass);
    assert.equal((await run(w)).reason, "review-pass");
    assert.match(w.posted()[0] ?? "", /passed/u);
  });
});

describe("an off written while a thread reply waits", () => {
  it("sends no reply and answers the off", async () => {
    const w = await opened();
    const finding = {
      id: "F1",
      severity: "MAJOR" as const,
      title: "Off by one",
      body: "Stops early.",
    };
    await w.verdicts.record({
      ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 0 },
      detail: { ...verdictDetail("Reviewed.", [finding], false), ...ON_MAIN },
    });
    const thread = w.host.addThread(w.pr, {
      author: MONA,
      body: "Rename this.",
      path: "src/widget.ts",
      line: 2,
    });
    w.agents.script(
      answer((request) => ({
        summary: "Fixed.",
        startHead: request.headSha,
        commits: ["c".repeat(40)],
        evidence: [],
        dispositions: [
          {
            finding: "F1",
            kind: "fixed",
            sha: "c".repeat(40),
            test: "test/widget.test.ts",
            testName: "counts",
          },
          {
            finding: thread.id,
            kind: "fixed",
            sha: "c".repeat(40),
            test: "test/widget.test.ts",
            testName: "counts",
          },
        ],
        threadReplies: [{ threadId: thread.id, body: "Done.", resolves: true }],
      })),
    );
    w.host.whileWaiting("threads.reply", () => {
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    });
    const outcome = await run(w, "run.fixer");
    assert.equal(outcome.reason, "no-consent");
    assert.equal(w.host.callsTo("threads.reply").length, 0);
    assert.deepEqual(w.host.peekThreads(w.pr)[0]?.replies, []);
    assert.match(
      offAnswer(w.posted()) ?? "",
      /^Hail is off on this pull request, stopped by `mona`/u,
    );
    assert.equal(w.posted().length, 1);
  });
});

describe("an off written while the answer of an earlier round waits", () => {
  for (const kind of [REVIEW, "run.fixer", "run.external-review", "run.scan"] as const) {
    it(`${kind}: ends the job by the off, not only the recovery`, async () => {
      const w = await opened();
      const thread = w.host.addThread(w.pr, { author: MONA, body: "Rename this." });
      const [first] = w.host.peekThreads(w.pr);
      assert.ok(first);
      // A round of Hail's pushed this head, and its worker died before it answered.
      await w.effects.reserve(THREAD, FIX_ANSWER_EFFECT, w.head());
      await w.effects.confirm(THREAD, FIX_ANSWER_EFFECT, w.head(), {
        ...{ summary: "Fixed.", dispositions: [], internalIds: [], unanswered: [] },
        threadReplies: [{ threadId: thread.id, body: "Done.", resolves: false }],
        threadIds: [thread.id],
        shown: {},
      });
      w.host.whileWaiting("comments.post", () => {
        w.clock.advance(1_000);
        w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
      });
      const outcome = await run(w, kind);
      assert.equal(outcome.reason, "no-consent");
      assert.equal(w.agents.calls.length, 0, "no agent starts");
      assert.equal(await w.effects.get(THREAD, FIX_ANSWER_ENDED_EFFECT, w.head()), null);
      assert.equal(w.posted().length, 1);
      assert.match(offAnswer(w.posted()) ?? "", /stopped by `mona`/u);
      assert.deepEqual(outcome.followUps ?? [], []);
    });
  }
});

describe("every kind of job", () => {
  /** A handler of any kind that looks for an `off` before it would write. */
  const looks = async (w: World, kind: JobKind, before = () => Promise.resolve()) => {
    const { settings } = w.harness;
    assert.ok(settings);
    const registry = registerHandlers(w.deps, {
      [kind]: () => async (ctx: Parameters<typeof stopIfOff>[1]) => {
        try {
          await stopIfOff(w.deps, ctx, { settings, pr: w.pr }, THREAD);
        } finally {
          await before();
        }
        return { kind: "done", summary: "wrote" };
      },
    });
    const handler = registry.get(kind);
    assert.ok(handler);
    return handler(w.context(kind));
  };

  for (const kind of JOB_KINDS) {
    it(`${kind}: an off found before a write ends the job and is answered once`, async () => {
      const w = await opened();
      w.clock.advance(1_000);
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
      const outcome = await looks(w, kind);
      assert.equal(outcome.reason, "no-consent");
      assert.equal(w.posted().length, 1);
      assert.match(offAnswer(w.posted()) ?? "", /stopped by `mona`/u);
    });
  }

  it("goes again when a newer opt-in outlives the off, so nothing it planned is lost", async () => {
    const w = await opened();
    w.clock.advance(1_000);
    w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    // The label is set again right after the look that found the off.
    const optIn = (): Promise<void> => {
      const { labels } = w.host.peekPr(w.pr);
      w.clock.advance(1_000);
      w.host.editPr(w.pr, { labels: [] }, MONA);
      w.host.editPr(w.pr, { labels }, MONA);
      return Promise.resolve();
    };
    await assert.rejects(looks(w, "comment", optIn), RunnersPausedError);
    assert.deepEqual(w.posted(), []);
    // The second time it finds nothing in the way.
    assert.equal((await looks(w, "comment")).summary, "wrote");
  });
});
