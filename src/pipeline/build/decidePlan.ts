/** Turns a checked planner answer into the state and reason for its issue row. Pure. */
import type { Read } from "./facts.js";
import { concerns, storedConcern } from "./concerns.js";
import type { ConcernRules, FoundConcern, PlanApproval } from "./concerns.js";
import { judgePlan, planFits } from "./judgePlan.js";
import type { PlanRules } from "./judgePlan.js";
import { changedPlanPaths, validatePlan } from "./validatePlan.js";
import type { PlanFileFact } from "./validatePlan.js";
import type { PlanAnswer } from "../types.js";

export interface DecidePlanInput {
  readonly plan: PlanAnswer;
  readonly files: readonly PlanFileFact[];
  readonly protectedPaths: readonly string[];
  readonly concernRules: ConcernRules;
  /** Title and description. */
  readonly issueText: string;
  readonly labels: Read<readonly string[]>;
  readonly planDigest: string;
  readonly rules: PlanRules;
  /** A maintainer approved exactly this plan, with the concerns it had then. Null: nobody did. */
  readonly approval: PlanApproval | null;
  /** A part of an earlier split is never split again. */
  readonly isPart: boolean;
}

export type PlanLanding =
  | { readonly kind: "unusable"; readonly code: "build-plan-unusable"; readonly sentence: string }
  | {
      readonly kind: "land";
      readonly state: "ready" | "split" | "question" | "done" | "stopped";
      readonly code: string;
      readonly sentence: string;
      /** PlanApproval["concerns"] entries, for a later approval. */
      readonly concerns: readonly { readonly kind: FoundConcern["kind"]; readonly text: string }[];
    };

const read = <T>(value: T): Read<T> => ({ ok: true, value });

function landing(
  state: Extract<PlanLanding, { readonly kind: "land" }>["state"],
  code: string,
  sentence: string,
  found: readonly FoundConcern[],
): PlanLanding {
  return { kind: "land", state, code, sentence, concerns: found.map(storedConcern) };
}

/** Validate, add host concerns, then apply the existing plan ruling. */
export function decidePlan(input: DecidePlanInput): PlanLanding {
  const checked = validatePlan(input.plan, {
    files: input.files,
    protectedPaths: input.protectedPaths,
  });
  if (checked.refusalReasons.length > 0) {
    return {
      kind: "unusable",
      code: "build-plan-unusable",
      sentence: "The planner did not return a usable plan, so planning cannot continue.",
    };
  }

  const concernRuling = concerns(input.concernRules, {
    when: "plan",
    paths: read(changedPlanPaths(input.plan)),
    labels: input.labels,
    text: read(`${input.issueText}\n${input.plan.change}`),
    added: read(input.plan.concerns),
    approved: read(input.approval),
    planDigest: read(input.planDigest),
  });
  const facts = {
    ...checked.facts,
    needsApproval: read(concernRuling.outcome !== "clear"),
    approvalLabels: input.labels,
    approval: read(input.approval),
    digest: read(input.planDigest),
  };

  if (
    input.isPart &&
    Number.isSafeInteger(input.rules.maxChangedLines) &&
    input.rules.maxChangedLines >= 1 &&
    Number.isSafeInteger(input.rules.maxFiles) &&
    input.rules.maxFiles >= 1 &&
    Number.isFinite(input.rules.maxShare) &&
    input.rules.maxShare > 0 &&
    input.rules.maxShare <= 1 &&
    facts.lines.ok &&
    facts.files.ok &&
    !planFits(facts.lines.value, facts.files.value, input.rules)
  ) {
    return landing(
      "question",
      "build-part-too-big",
      "This part does not fit in one pull request, so a person must decide what to do.",
      concernRuling.concerns,
    );
  }

  const ruling = judgePlan(facts, input.rules);
  switch (ruling.outcome) {
    case "build":
      return landing("ready", "build-planned", ruling.reason, concernRuling.concerns);
    case "wait for approval":
      return landing("question", "build-plan-approval", ruling.reason, concernRuling.concerns);
    case "split":
      return landing("split", "build-split", ruling.reason, concernRuling.concerns);
    case "ask before the split":
      return landing("question", "build-split-approval", ruling.reason, concernRuling.concerns);
    case "propose only":
      return landing("question", "build-split-proposed", ruling.reason, concernRuling.concerns);
    case "protected":
      return landing("stopped", "build-protected-path", ruling.reason, concernRuling.concerns);
    case "already done":
      return landing("done", "build-already-done", ruling.reason, concernRuling.concerns);
    case "question":
      return landing(
        "question",
        input.plan.question !== undefined
          ? "build-question"
          : concernRuling.outcome !== "clear"
            ? "build-needs-approval"
            : "build-plan-unclear",
        ruling.reason,
        concernRuling.concerns,
      );
    default: {
      const exhaustive: never = ruling;
      return exhaustive;
    }
  }
}
