/** The builder's accounted turns and the checkout host operations required by runBuild. */
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { BuildPromptInput } from "./issuePrompt.js";
import { correctBuildPrompt, renderBuildPrompt, repairIssuePrompt } from "./issuePrompt.js";
import { createIssueTurns } from "./issueTurn.js";
import type { IssueCheckout } from "./issueTurn.js";
import type { PlanStop } from "./planRun.js";
import type { RoleSettings } from "./ports.js";
import type { BuildCheckoutPort, BuildCheckoutRequest } from "./buildPorts.js";
import type { BuildQuestion, BuildRunPorts, KeptWork } from "./buildRun.js";
import type { AgentStepDeps } from "./ports.js";
import type { PushScan } from "./fixPorts.js";
import type { BuildCheckout } from "./buildPorts.js";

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
  "ask" | "commit" | "holdsSecret" | "keep" | "resume" | "close"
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
    ask: async (question) => {
      let prompt: string;
      if (question.kind === "build") {
        const rendered = renderBuildPrompt({ ...options.prompt, nonce: options.nonce });
        if (!rendered.ok) return { kind: "failed", reason: "prompt-too-large", transient: false };
        prompt = rendered.prompt.text;
      } else if (question.kind === "repair") {
        prompt = repairIssuePrompt(question.problem, options.nonce, question.raw);
      } else {
        prompt = correctBuildPrompt(question.code, question.tell, options.nonce);
      }
      return turns.ask(prompt);
    },
    commit: async () => {
      if (turns.processLeft()) throw new TransientError("a process still works in the checkout");
      const host = await checkout();
      await host.commitLeftovers();
      const head = await host.head();
      return head === options.request.baseSha ? null : head;
    },
    holdsSecret: async () => {
      const host = await checkout();
      return !options.scanPush(await host.pendingDiff()).push;
    },
    keep: async (): Promise<KeptWork> => {
      const result = await (await checkout()).preserve("build-interrupted");
      if (result.kind === "saved") return { kind: "kept", work: result.id };
      if (result.kind === "nothing-to-save") return { kind: "kept", work: null };
      return { kind: "too-large" };
    },
    resume: async (id) => {
      const host = await checkout();
      return host.resumeWork(id);
    },
    close: async () => turns.close(),
  };
}

export type BuildTurnQuestion = BuildQuestion;
export type BuildIssueCheckout = IssueCheckout;
