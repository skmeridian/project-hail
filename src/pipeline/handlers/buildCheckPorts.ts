/** What {@link checkBuild} asks about one build, from its checkout and its approved plan. */
import { concerns } from "../build/concerns.js";
import type { ConcernRules, FoundConcern, PlanApproval } from "../build/concerns.js";
import type { BuildCheckPorts, BuildHold } from "./buildCheck.js";
import type { BuildCheckout } from "./buildPorts.js";

export interface BuildCheckPortOptions {
  readonly checkout: BuildCheckPorts["checkout"] & Pick<BuildCheckout, "changed" | "textAt">;
  readonly rules: ConcernRules;
  /** The concerns a maintainer approved with exactly this plan. Of another plan it counts as none. */
  readonly approval: PlanApproval | null;
  readonly planDigest: string;
  readonly planText: string;
  readonly protectedPaths: readonly string[];
  readonly neverDocumentation: readonly string[];
  readonly maxChangedLines: number;
  readonly signal: AbortSignal;
}

const holdOf =
  (kind: "concern" | "protected-path") =>
  ({ reason, about }: FoundConcern): BuildHold => ({
    kind,
    text: kind === "concern" ? `${reason} (${about})` : `It changes a protected path. (${about})`,
  });

export function createBuildCheckPorts(options: BuildCheckPortOptions): BuildCheckPorts {
  const { checkout, rules, planText, planDigest, approval } = options;
  /** The labels and the agent's own questions were judged on the plan; a build changes neither. */
  const found = (by: ConcernRules, paths: readonly string[]) =>
    concerns(by, {
      when: "built",
      labels: { ok: true, value: [] },
      added: { ok: true, value: [] },
      paths: { ok: true, value: paths },
      text: { ok: true, value: planText },
      planDigest: { ok: true, value: planDigest },
      approved: { ok: true, value: approval },
    }).concerns;
  return {
    checkout,
    changed: (commit) => checkout.changed(commit),
    holds: (paths) =>
      Promise.resolve([
        ...found({ labels: [], words: [], paths: options.protectedPaths }, paths).map(
          holdOf("protected-path"),
        ),
        ...found(rules, paths).map(holdOf("concern")),
      ]),
    surroundings: (paths) =>
      Promise.resolve({
        changedPaths: { ok: true, value: paths },
        // Nothing approves an exact change of dependencies yet.
        dependencyApproval: { ok: true, value: false },
        neverDocumentation: { ok: true, value: options.neverDocumentation },
        // `judge` ran before: the push policy refuses a deleted, skipped or weakened test
        // (`evaluatePushPolicy` in src/workspace/policy.ts).
        testTampered: { ok: true, value: false },
      }),
    textAt: (file, commit) => checkout.textAt(file, commit),
    maxChangedLines: options.maxChangedLines,
    signal: options.signal,
  };
}
