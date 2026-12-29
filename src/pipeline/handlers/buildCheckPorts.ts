/** Composes the host facts used by the finished build checker. */
import { concerns, storedConcern } from "../build/concerns.js";
import type { ConcernRules, PlanApproval } from "../build/concerns.js";
import { matchesGlob } from "../aiSkip.js";
import type { BuildCheckPorts, ProofSurroundings } from "./buildCheck.js";
import type { BuildCheckout } from "./buildPorts.js";

export interface BuildCheckPortOptions {
  readonly checkout: BuildCheckPorts["checkout"] & Pick<BuildCheckout, "changed" | "textAt">;
  readonly rules: ConcernRules;
  readonly approval: PlanApproval | null;
  readonly planDigest: string;
  readonly planText: string;
  readonly protectedPaths: readonly string[];
  readonly neverDocumentation: readonly string[];
  readonly maxChangedLines: number;
  readonly signal: AbortSignal;
}

/** One set of concerns and proof surroundings, with every missing read failing closed. */
export function createBuildCheckPorts(options: BuildCheckPortOptions): BuildCheckPorts {
  const { checkout } = options;
  let commitForHolds: string | null = null;
  const holds: BuildCheckPorts["holds"] = async (paths) => {
    const details: string[] = [];
    const protectedTexts: string[] = [];
    for (const path of paths) {
      if (
        !options.protectedPaths.some((pattern) =>
          matchesGlob(pattern.toLowerCase(), path.toLowerCase()),
        )
      )
        continue;
      const name = storedConcern({ source: "rule", kind: "path", about: path, reason: "" }).text;
      const approved =
        options.approval?.concerns.some((item) => item.kind === "path" && item.text === name) ===
        true;
      if (approved) continue;
      if (commitForHolds === null) {
        details.push("A protected path could not be checked against the built commit.");
      } else {
        const text = await checkout.textAt(path, commitForHolds);
        if (text === null) details.push(`The protected path ${path} could not be read.`);
        else protectedTexts.push(text);
      }
      details.push(`The changed protected path ${path} was not named in the approved plan.`);
    }
    const result = concerns(options.rules, {
      when: "built",
      labels: { ok: true, value: [] },
      paths: { ok: true, value: paths },
      text: { ok: true, value: [options.planText, ...protectedTexts].join("\n") },
      added: { ok: true, value: [] },
      planDigest: { ok: true, value: options.planDigest },
      approved: { ok: true, value: options.approval },
    });
    return [...new Set([...result.concerns.map((item) => item.reason), ...details])];
  };
  const surroundings: BuildCheckPorts["surroundings"] = (paths): Promise<ProofSurroundings> =>
    Promise.resolve({
      changedPaths: { ok: true, value: paths },
      dependencyApproval: { ok: true, value: false },
      neverDocumentation: { ok: true, value: options.neverDocumentation },
      // The accepted host push policy has already refused deleted, skipped or weakened tests
      // in evaluatePushPolicy (src/workspace/policy.ts), before this proof runs.
      testTampered: { ok: true, value: false },
    });
  return {
    checkout,
    changed: async (commit) => {
      commitForHolds = commit;
      return checkout.changed(commit);
    },
    holds,
    surroundings,
    textAt: (file, commit) => checkout.textAt(file, commit),
    maxChangedLines: options.maxChangedLines,
    signal: options.signal,
  };
}

/** Stable data form of an approved concern, for callers assembling the approval. */
export { storedConcern };
