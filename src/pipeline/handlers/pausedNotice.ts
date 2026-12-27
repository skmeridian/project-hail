/** The one message a pull request gets while its agent runs wait for something a person can help with. */
import type { BreakerRecord, HandlerContext } from "../../core/types.js";
import { CHECKOUTS_LEFT, RunnersPausedError, isLeaseNotHeld } from "../../core/types.js";
import { scopeKey } from "../budget.js";
import { buildNotice } from "../notices.js";
import type { SignInHelp } from "../../runners/types.js";
import type { Notice } from "../types.js";
import type { TurnInput } from "./agentTurn.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import type { PauseTally } from "./externalAgentWait.js";
import { OffFoundError } from "./post.js";
import { postNotice } from "./postNotice.js";

/** Why an agent was paused, in words. The breaker's own reason is a code. */
const WHY: Readonly<Record<string, string>> = {
  "usage-exhausted": "its usage allowance ran out",
  auth: "it is signed out or its key was refused",
  outdated: "its program is too old",
  budget: "its budget is used up",
};

/** What the notice knows about how an agent gets its credential. */
export type SignInLookup = (runnerId: string) => {
  readonly help?: SignInHelp;
  readonly key: boolean;
};

/** What a person does about a signed-out agent, with the command of its tool where one is known. */
function signInAction(runnerId: string, lookup: SignInLookup): string {
  const { help, key } = lookup(runnerId);
  if (key) return `Give ${runnerId} a valid API key.`;
  if (help === undefined) return `Sign ${runnerId} in again on the machine where Hail runs it.`;
  const token =
    help.tokenCommand === undefined
      ? ""
      : ` If Hail is given this sign-in as a token, make a new one with \`${help.tokenCommand}\` instead.`;
  return (
    `Sign ${runnerId} in again: run \`${help.command}\` on the machine where Hail runs it, ` +
    `as the same user and with the same sign-in directory.${token}`
  );
}

/**
 * Builds the notice. Pure.
 *
 * Invariant: the reason code is constant, so the notice's key is the head
 * alone: a review and a fix that wait at the same commit, or a second agent
 * that is paused meanwhile, do not add another.
 */
export function pausedNotice(
  threadKey: string,
  head: string,
  held: readonly BreakerRecord[],
  signIn: SignInLookup = () => ({ key: false }),
): Notice {
  const signedOut = held.filter(({ scope, reason }) => scope === "runner" && reason === "auth");
  const names = held.map(({ scope, scopeId }) => scopeKey(scope, scopeId));
  const why = held.map(({ scope, scopeId, reason, openedAt }) => {
    const cause = WHY[reason] ?? reason;
    return `${scopeKey(scope, scopeId)} is paused since ${openedAt.toISOString()}: ${cause}.`;
  });
  return buildNotice({
    kind: "runner-paused",
    threadKey,
    head,
    reason: "agent-paused",
    what: "This pull request waits: every agent that could take the next step is paused until a person resumes one.",
    why: why.join(" "),
    actions: [
      ...signedOut.map(({ scopeId }) => signInAction(scopeId, signIn)),
      ...(signedOut.length === held.length
        ? []
        : ["Fix the cause, or wait until the allowance is back."]),
      `Then run ${names.map((name) => `\`hail breaker clear ${name}\``).join(" or ")} where Hail runs. ` +
        "Work resumes by itself afterwards.",
    ],
  });
}

/** Says that no run starts while earlier checkouts are still there. Pure; one per head, like {@link pausedNotice}. */
export function checkoutsLeftNotice(threadKey: string, head: string, count: number): Notice {
  return buildNotice({
    kind: "runner-paused",
    threadKey,
    head,
    reason: CHECKOUTS_LEFT,
    what: "This pull request waits: no new agent run starts for it.",
    why:
      `${String(count)} checkouts of earlier runs are still on the machine where Hail runs. A program ` +
      "in them could not be ended, or their files could not be removed. Every new run would add " +
      "another one, until the disk is full.",
    actions: [
      "Look for `gc.failed` in Hail's log on that machine: it names what could not be ended or removed, and why.",
      "End those programs, or restart the machine. Hail tries the cleanup again by itself, and work resumes once one checkout is gone.",
    ],
  });
}

/**
 * Says that the external review of a commit has been paused again and again,
 * or for days. Pure; one per head, like {@link pausedNotice}. Nothing is
 * stopped: every pause ends by itself, but others can use a budget up first
 * every time it opens again.
 */
export function longWaitNotice(
  threadKey: string,
  head: string,
  wait: PauseTally & { readonly until: Date; readonly budget: boolean },
): Notice {
  const { pauses, since, until, budget } = wait;
  const what = budget ? "a budget that is used up" : "the usage limit of an agent to end";
  return buildNotice({
    kind: "runner-paused",
    threadKey,
    head,
    reason: "external-agent-waits",
    what: `The external review of this commit is still waiting for ${what}.`,
    why:
      `It waits since ${since.toISOString()} and was paused ${pauses === 1 ? "once" : `${String(pauses)} times`} ` +
      `at this commit. The present pause ends at ${until.toISOString()}. Other pull requests may use ` +
      "up what becomes free before this one gets its turn.",
    actions: [
      "You can leave it: Hail goes on waiting and tries again after each pause.",
      budget
        ? "If this happens every time, raise the budget in Hail's configuration."
        : "If this happens every time, name another agent for this reviewer in Hail's configuration.",
    ],
  });
}

/** What a turn calls before its job goes back to waiting: each posts its notice once per head. */
export function waitNotices(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
): Required<Pick<TurnInput, "onHeld" | "onCheckoutsLeft">> & {
  /** For a wait that ends by itself but has lasted long ({@link longWaitNotice}). */
  readonly onLongWait: (wait: Parameters<typeof longWaitNotice>[2]) => Promise<void>;
} {
  return {
    onHeld: (held) => announcePause(deps, ctx, scope, at, held),
    onCheckoutsLeft: (count) =>
      announce(deps, ctx, scope, checkoutsLeftNotice(at.threadKey, at.head, count)),
    onLongWait: (wait) => announce(deps, ctx, scope, longWaitNotice(at.threadKey, at.head, wait)),
  };
}

async function announcePause(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
  held: readonly BreakerRecord[],
): Promise<void> {
  const { agentStep } = deps;
  const notice = pausedNotice(at.threadKey, at.head, held, (id) => {
    const runner = agentStep.runners.get(id);
    if (runner === undefined) return { key: false };
    const { mode } = agentStep.runnerAuth(id);
    const help = runner.signIn?.[mode];
    return { key: mode === "api-key", ...(help === undefined ? {} : { help }) };
  });
  await announce(deps, ctx, scope, notice);
}

/**
 * Posts the notice of a job that is about to wait.
 *
 * Invariants:
 * - At most one per head, whatever number of jobs wait there and however
 *   often each looks again: it goes through the notice's once-only effect.
 * - It is not a stop: no terminal notice is recorded, so the pull request
 *   goes on by itself once the cause is gone.
 * - A post that fails is logged and does not change what the job does. It
 *   still waits, and the next time it looks the post is tried again.
 */
async function announce(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  notice: Notice,
): Promise<void> {
  const { head } = notice;
  try {
    const result = await postNotice(deps, ctx, scope, notice);
    ctx.log.event("notice.waiting", { notice: notice.kind, head, result });
  } catch (error) {
    // A failed post is logged and the job still waits. An `off`, a role that
    // cannot be read, or a lost lease is the step's, so it is not swallowed.
    if (error instanceof OffFoundError || error instanceof RunnersPausedError) throw error;
    if (isLeaseNotHeld(error)) throw error;
    ctx.log.event("notice.waiting-failed", {
      head,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
