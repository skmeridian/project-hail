/** The builder's accounted turns and the checkout host operations required by runBuild. */
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import { redact } from "../../util/redact.js";
import type { RepoRef } from "../../forge/types.js";
import type { BuildPromptInput } from "./issuePrompt.js";
import { renderBuildPrompt, repairIssuePrompt } from "./issuePrompt.js";
import { createIssueTurns } from "./issueTurn.js";
import type { PlanStop } from "./planRun.js";
import type { RoleSettings } from "./ports.js";
import type { BuildCheckout, BuildCheckoutPort, BuildCheckoutRequest } from "./buildPorts.js";
import type { BuildRunPorts, KeptWork } from "./buildRun.js";
import type { AgentStepDeps } from "./ports.js";
import type { PushScan } from "./fixPorts.js";

type TurnDeps = Parameters<typeof createIssueTurns>[0]["deps"];

export interface BuildTurnOptions {
  readonly deps: TurnDeps & Pick<AgentStepDeps, "kit">;
  readonly ctx: HandlerContext;
  readonly repo: RepoRef;
  readonly request: BuildCheckoutRequest;
  readonly checkouts: BuildCheckoutPort;
  readonly settings: RoleSettings;
  readonly labels: readonly string[] | null;
  readonly turns: readonly string[];
  readonly nonce: string;
  readonly prompt: BuildPromptInput;
  readonly checkStop: () => Promise<PlanStop | null>;
  readonly onTurn: (turnOf: string) => Promise<void>;
  readonly scanPush: (diff: string) => PushScan;
}

export type BuildTurns = Pick<
  BuildRunPorts,
  "ask" | "commit" | "secrets" | "keep" | "resume" | "close"
> & {
  readonly checkout: () => Promise<BuildCheckout>;
};

/** Builds the agent and checkout ports consumed by runBuild and checkBuild. */
export function createBuildTurns(options: BuildTurnOptions): BuildTurns {
  let made: Awaited<ReturnType<BuildCheckoutPort["acquire"]>> = null;
  const turns = createIssueTurns({
    deps: options.deps,
    ctx: options.ctx,
    repo: options.repo,
    role: "build",
    profile: "workspace-write",
    settings: options.settings,
    labels: options.labels,
    turns: options.turns,
    nonce: options.nonce,
    headSha: options.request.baseSha,
    checkStop: options.checkStop,
    acquire: async () => {
      made = await options.checkouts.acquire(options.request);
      return made;
    },
    prepare: async () => made !== null && (await made.prepare(options.ctx.signal)).kind === "ready",
    onTurn: options.onTurn,
  });

  const checkout = async () => {
    const available = await turns.checkout();
    if (available === null || made === null)
      throw new TransientError("the build checkout is not ready");
    return made;
  };

  return {
    checkout,
    ask: async (question, count) => {
      const { prompt, nonce } = options;
      if (question.kind === "repair") {
        return turns.ask(repairIssuePrompt(question.problem, nonce, question.raw), count);
      }
      // Every turn is a new session: a correction gets the whole task again, and what failed.
      const failed =
        question.kind === "correct"
          ? { failed: { code: question.code, output: redact(question.tell) } }
          : {};
      const rendered = renderBuildPrompt({ ...prompt, nonce, ...failed });
      if (!rendered.ok) return { kind: "failed", reason: "prompt-too-large", transient: false };
      return turns.ask(rendered.prompt.text, count);
    },
    commit: async () => {
      if (turns.processLeft()) throw new TransientError("a process still works in the checkout");
      // Nothing was checked out, so no agent ran.
      if (made === null) return null;
      await made.commitLeftovers();
      const head = await made.head();
      return head === options.request.baseSha ? null : head;
    },
    secrets: async () => {
      const scan = options.scanPush(await (await checkout()).pendingDiff());
      if (scan.push) return "none";
      return scan.reason === "scan-incomplete" ? "incomplete" : "found";
    },
    keep: async (): Promise<KeptWork> => {
      const result = await (await checkout()).preserve("build-interrupted");
      if (result.kind === "saved") return { kind: "kept", work: result.id };
      if (result.kind === "nothing-to-save") return { kind: "kept", work: null };
      return { kind: "too-large" };
    },
    resume: async (id) => {
      const available = await turns.checkout();
      // The base is gone, so nothing can be put on it. The next turn ends with that.
      if (made === null) return false;
      if (available === null) throw new TransientError("the build checkout is not ready");
      return made.resumeWork(id);
    },
    close: async () => turns.close(),
  };
}
