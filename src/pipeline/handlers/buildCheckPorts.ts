/** What {@link checkBuild} asks about one build, from its checkout and its approved plan. */
import { concerns } from "../build/concerns.js";
import type { ConcernRules, FoundConcern, PlanApproval } from "../build/concerns.js";
import type { Read } from "../build/facts.js";
import type { BuildCheckPorts, BuildHold } from "./buildCheck.js";
import type { BuildCheckout } from "./buildPorts.js";

export interface BuildCheckPortOptions {
  readonly checkout: BuildCheckPorts["checkout"] & Pick<BuildCheckout, "changed" | "textAt">;
  readonly rules: ConcernRules;
  /** The concerns a maintainer approved with exactly this plan. Of another plan it counts as none. */
  readonly approval: PlanApproval | null;
  readonly planDigest: string;
  readonly planText: string;
  /** The labels as they are now: a maintainer may have added one that asks first. */
  readonly labels: () => Promise<Read<readonly string[]>>;
  /** Whether the push policy guards the file as a test. */
  readonly isTestFile: (path: string) => boolean;
  readonly neverDocumentation: readonly string[];
  readonly maxChangedLines: number;
  readonly signal: AbortSignal;
}

const holdOf = ({ reason, about }: FoundConcern): BuildHold => ({
  kind: "concern",
  text: `${reason} (${about})`,
});

export function createBuildCheckPorts(options: BuildCheckPortOptions): BuildCheckPorts {
  const { checkout, rules, planText, planDigest, approval } = options;
  /** The agent's own questions were judged on the plan. */
  const found = (paths: readonly string[], labels: Read<readonly string[]>) =>
    concerns(rules, {
      when: "built",
      labels,
      added: { ok: true, value: [] },
      paths: { ok: true, value: paths },
      text: { ok: true, value: planText },
      planDigest: { ok: true, value: planDigest },
      approved: { ok: true, value: approval },
    }).concerns;
  return {
    checkout,
    changed: (commit) => checkout.changed(commit),
    holds: async (paths) => found(paths, await options.labels()).map(holdOf),
    isTestFile: options.isTestFile,
    surroundings: (paths) =>
      Promise.resolve({
        changedPaths: { ok: true, value: paths },
        // Nothing approves an exact change of dependencies yet.
        dependencyApproval: { ok: true, value: false },
        neverDocumentation: { ok: true, value: options.neverDocumentation },
        // `judge` ran before: the push policy refuses a deleted or skipped test. Lines taken
        // out of one, where that is allowed at all, are a hold in `checkBuild`.
        testTampered: { ok: true, value: false },
      }),
    textAt: (file, commit) => checkout.textAt(file, commit),
    maxChangedLines: options.maxChangedLines,
    signal: options.signal,
  };
}
