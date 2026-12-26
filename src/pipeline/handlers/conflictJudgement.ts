/**
 * What the host makes of a conflict before an agent sees it and after the
 * agent is done. Pure: every sentence is the host's, and nothing an agent
 * wrote is in one.
 */
import type { ResolveResult } from "../types.js";
import type { ConcludedMerge, LaidOutConflict, UnresolvedReason } from "./syncPorts.js";

/** Why a conflict stays open, for the one notice about it. */
export interface Unsettled {
  readonly reason: string;
  readonly why: string;
}

const WHY: Readonly<Record<UnresolvedReason, string>> = {
  "markers-left": "The agent left conflict markers in a file.",
  "outside-conflict": "The agent changed files that did not conflict.",
  "not-text":
    "A conflicted file is not text (binary, a link or a submodule), so there are no two sides to combine.",
  lockfile: "A lockfile that both sides changed could not be regenerated.",
};

/** The agent, or the lack of a stated choice, leaves the decision to a person. */
export const UNDECIDED: Unsettled = {
  reason: "undecided",
  why: "The agent did not settle the conflict: somebody has to decide between the two sides.",
};

/**
 * Why no agent may or can settle this conflict; null when one may try. Asked
 * before anything is spent.
 */
export function beyondAnAgent(
  { files, lockfiles }: LaidOutConflict,
  settings: {
    /** Whether a command that makes the lockfiles again is configured. */
    readonly regenerates: boolean;
    /** Whether only a person may change this path. */
    isProtected(path: string): boolean;
  },
): Unsettled | null {
  const paths = [...files.map(({ path }) => path), ...lockfiles];
  if (paths.some((path) => settings.isProtected(path))) {
    return {
      reason: "conflict-protected",
      why: "A file that only a person may change is in conflict with the base branch.",
    };
  }
  // With a lockfile alone, its regeneration was tried by the merge and failed.
  if (lockfiles.length > 0 && (!settings.regenerates || files.length === 0)) {
    return { reason: "lockfile", why: WHY.lockfile };
  }
  if (files.some(({ text }) => text === null)) {
    return { reason: "not-text", why: WHY["not-text"] };
  }
  return null;
}

/**
 * Whether the merge the host made of the agent's files may go on: its commit,
 * or why the conflict stays open.
 *
 * Invariants:
 * - An agent that says it did not settle the conflict is believed.
 * - A conflicted file that is still what git left counts as settled only when
 *   the result names it with the choice to keep it: nobody touched it, so
 *   nothing else tells a decision from an oversight. `delete` for a file that
 *   is still there contradicts the tree and settles nothing.
 * - What the agent says about a file it did change is not used: the host has
 *   looked at the files themselves.
 */
export function judgeSettled(
  { resolved, choices }: Pick<ResolveResult, "resolved" | "choices">,
  done: ConcludedMerge,
): { readonly head: string } | Unsettled {
  if (!resolved) return UNDECIDED;
  if (done.kind === "unresolved") {
    const why = done.reasons.map((reason) => WHY[reason]).join(" ");
    return { reason: done.reasons[0] ?? UNDECIDED.reason, why: why === "" ? UNDECIDED.why : why };
  }
  const kept = new Set(choices.flatMap(({ path, choice }) => (choice === "keep" ? [path] : [])));
  return done.untouched.every((path) => kept.has(path)) ? { head: done.head } : UNDECIDED;
}
