import { createHash } from "node:crypto";

import { isAbort } from "../../runners/direct/errors.js";
import type { Disposition, FixClaimCheck } from "../types.js";

/** One instruction line taken from a trusted pull request body, with the id prompts and declines use for it. */
export interface SpecLine {
  /** `S-<8 hex>`, derived from the line's text by {@link specLineId}. */
  readonly id: string;
  /** The line's text without its `Spec:` prefix. */
  readonly text: string;
}

/** What the host measured about one `fixed` claim. The host fills this in; the agent's word is not an input. */
export interface FixClaimObservation {
  /** Whether the claimed commit is on the pushed branch and not already on the base. `null`: could not be determined. */
  readonly shaOnBranch: boolean | null;
  /** Whether the named test exists at that commit. `null`: could not be determined. Ignored when no test is named. */
  readonly testExists: boolean | null;
  /**
   * What happened to the named test when the host ran it at that commit, by
   * the runner's own report. `not-found`: the runner finished and reports no
   * such test as run. `infra-error`: a run that says nothing about the code
   * (the runner timed out, wrote no report, or the test fails on the base
   * too). `not-run`: there is nothing configured to run it with.
   */
  readonly run:
    | {
        readonly kind: "passed";
        readonly testsRun: number;
        /**
         * Whether the same test, as the fixer left it, failed on the code
         * before the fix. `false`: it passes there too, so it shows nothing.
         * `null`: could not be told.
         */
        readonly failedBefore: boolean | null;
      }
    | { readonly kind: "failed"; readonly testsRun: number }
    | { readonly kind: "not-found" }
    | { readonly kind: "infra-error"; readonly detail: string }
    | { readonly kind: "not-run" };
}

/** What a repository requires of a `fixed` claim beyond a passing run. */
export interface FixClaimPolicy {
  /** True: a `fixed` disposition that names no test is refuted, not only unproven. */
  readonly requireTest: boolean;
  /** True: a test that passes without the fix refutes the claim instead of leaving it unproven. */
  readonly requireFailFirst: boolean;
}

type Refuted = Extract<FixClaimCheck, { kind: "refuted" }>;

/**
 * Checks a `fixed` claim against what the host observed and reports the
 * contract's {@link FixClaimCheck}. There is no second judgement type.
 *
 * Invariant: a claim is verified by running it, never by its shape, and the
 * agent that makes a claim never supplies its proof. All of these must hold:
 * the commit is one of the pull request's own; the claim names a test by
 * file and name; that test exists; the runner reports it as run (a filter
 * that matches nothing exits cleanly and proves nothing); it passed; and the
 * same test failed on the code before the fix.
 *
 * How the outcomes map onto the contract:
 * - `verified`: everything above held.
 * - `refuted`: the claim is false or unsupported; the finding stays open and
 *   goes back to the fixer. A claim that names no test where policy requires
 *   one, or whose test also passes without the fix, is `test-missing`: no
 *   test that proves the fix exists. `detail` says which.
 * - `unproven`: there is nothing to check it with (the claim names no test,
 *   nothing is configured to run one, or the test was not shown to fail
 *   without the fix). A normal outcome and nobody is at fault: the next
 *   review of the new head decides about a finding of the internal review,
 *   and a review thread stays open for a person.
 * - `infra-error`: the host could not tell (a run that says nothing about
 *   the code, a fact it could not determine). Never
 *   verified; the finding stays open and the fixer is neither failed nor
 *   re-run on this account.
 */
export function judgeFixClaim(
  claim: Extract<Disposition, { kind: "fixed" }>,
  observed: FixClaimObservation,
  policy: FixClaimPolicy,
): FixClaimCheck {
  const { finding } = claim;
  const refuted = (why: Refuted["why"], detail: string): FixClaimCheck => ({
    kind: "refuted",
    finding,
    why,
    detail,
  });
  const unknown = (detail: string): FixClaimCheck => ({ kind: "infra-error", finding, detail });

  if (observed.shaOnBranch === false) {
    return refuted("sha-not-on-branch", "The claimed commit is not one of the pull request's own.");
  }
  if (observed.shaOnBranch === null) {
    return unknown("Could not determine whether the claimed commit is on the branch.");
  }
  if (claim.test === undefined || claim.testName === undefined) {
    return policy.requireTest
      ? refuted("test-missing", "The claim names no test.")
      : { kind: "unproven", finding, detail: "The claim names no test by file and name." };
  }
  if (observed.testExists === false) {
    return refuted("test-missing", "The named test does not exist at the claimed commit.");
  } else if (observed.testExists === null) {
    return unknown("Could not determine whether the named test exists.");
  }
  const run = observed.run;
  if (run.kind === "not-run") {
    return { kind: "unproven", finding, detail: "Nothing is configured that can run the test." };
  }
  if (run.kind === "not-found") {
    return refuted("test-not-found", "The runner reports no such test as run.");
  }
  if (run.kind === "infra-error") {
    return unknown("The run failed for a reason unrelated to the change.");
  }
  if (!Number.isSafeInteger(run.testsRun) || run.testsRun < 1) {
    return refuted("no-tests-ran", "The run executed no test, so it proves nothing.");
  }
  if (run.kind === "failed") {
    return refuted("test-failed", "The test fails at the claimed commit.");
  }
  if (run.failedBefore === false) {
    const detail = "The named test also passes without the fix.";
    return policy.requireFailFirst
      ? refuted("test-missing", detail)
      : { kind: "unproven", finding, detail };
  }
  if (run.failedBefore === null) {
    const detail = "Could not show that the test fails without the fix.";
    return policy.requireFailFirst ? unknown(detail) : { kind: "unproven", finding, detail };
  }
  return {
    kind: "verified",
    finding,
    sha: claim.sha,
    testsRun: run.testsRun,
    failedFirst: true,
  };
}

function foldSpec(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/^\s*spec\s*:/iu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/**
 * The id of an instruction line: `S-` and the first 8 hex digits of the
 * SHA-256 of its text (case, spacing and a `Spec:` prefix aside).
 *
 * Invariant: the id is bound to what the line says, not to where it stands.
 * Editing, reordering or removing lines can never make an old id point at a
 * different instruction; a changed line simply has a new id.
 */
export function specLineId(text: string): string {
  return `S-${createHash("sha256").update(foldSpec(text), "utf8").digest("hex").slice(0, 8)}`;
}

/** Gives trusted `Spec:` lines their ids. Lines that say the same thing are listed once. */
export function identifySpecLines(specLines: readonly string[]): SpecLine[] {
  const byId = new Map<string, SpecLine>();
  for (const text of specLines) {
    const id = specLineId(text);
    if (foldSpec(text) !== "" && !byId.has(id)) byId.set(id, { id, text });
  }
  return [...byId.values()];
}

/**
 * Judges a `declined` disposition against the instruction lines currently in
 * force.
 *
 * Invariant: a fixer may decline a finding only by pointing at a line the
 * host itself took from a trusted body, and the pointer is bound to that
 * line's text: `specRef` must be the line's text-derived id (see
 * {@link specLineId}) or its exact text, case and spacing aside. The id is
 * recomputed here from each line's text, so a stale or positional id cites
 * nothing. The fixer's `reason` is prose and carries no authority; with no
 * trusted lines, every decline is rejected.
 *
 * Whether the line has anything to do with the finding is not judged here. So
 * an accepted decline is an answer somebody else can weigh, never a pass.
 *
 * @returns the matched line when the decline is accepted, otherwise a rejection.
 */
export function judgeDecline(
  claim: Extract<Disposition, { kind: "declined" }>,
  trustedSpecLines: readonly Pick<SpecLine, "text">[],
):
  | { readonly kind: "accepted"; readonly spec: SpecLine }
  | { readonly kind: "rejected"; readonly reason: string; readonly message: string } {
  const ref = foldSpec(claim.specRef);
  const spec =
    ref === ""
      ? undefined
      : identifySpecLines(trustedSpecLines.map((line) => line.text)).find(
          (line) => line.id.toLowerCase() === ref || foldSpec(line.text) === ref,
        );
  if (spec === undefined) {
    return {
      kind: "rejected",
      reason: "no-such-spec",
      message: "The decline does not cite an instruction line that is in force.",
    };
  }
  return { kind: "accepted", spec };
}

/** What the host made of a `no-change`. Either way the finding stays open. */
export type NoChangeJudgement =
  | { readonly kind: "left-open" }
  | { readonly kind: "rejected"; readonly reason: "source-not-file" }
  | { readonly kind: "infra-error" };

/**
 * Whether `text` is a path inside the repository. The same rule as the
 * checkout's own check: pipeline code cannot import that helper. Anything
 * else is never looked up, so a path cannot leave the tree.
 */
function isCheckoutPath(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (text === "" || /[\u0000-\u001f\u007f\\:]/u.test(text)) return false;
  return text.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function brokenSeal(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "WorkspaceTamperedError"
  );
}

/**
 * Judges a `no-change` answer against the git mode of its `source`.
 *
 * Invariant: `source` must be an existing regular file of the checkout
 * (`100644` or `100755`) at the judged commit. A missing path, a directory,
 * a symlink (`120000`) and any path that could leave the repository are
 * `source-not-file`, the same as any other rejected answer. An unsafe path
 * is rejected without calling `lookup`, so the lookup cannot make it a file.
 * A lookup that fails is an `infra-error`: nothing was measured. An abort
 * and a broken git-directory seal are not that: they propagate.
 * The answer closes nothing: the finding stays open.
 */
export async function judgeNoChange(
  source: string,
  lookup: (source: string) => Promise<string | null>,
): Promise<NoChangeJudgement> {
  if (!isCheckoutPath(source)) return { kind: "rejected", reason: "source-not-file" };
  let mode: string | null;
  try {
    mode = await lookup(source);
  } catch (error) {
    if (isAbort(error) || brokenSeal(error)) throw error;
    return { kind: "infra-error" };
  }
  if (mode !== "100644" && mode !== "100755") {
    return { kind: "rejected", reason: "source-not-file" };
  }
  return { kind: "left-open" };
}

/** What the host knows when it considers resolving a review thread after a fixer's reply. */
export interface ThreadResolutionInput {
  /** The fixer asked for the thread to be resolved. */
  readonly requested: boolean;
  /**
   * The host's check of the claim the reply rests on ({@link FixClaimCheck}),
   * `accepted` for an accepted decline, `null` when the reply rests on no claim.
   */
  readonly claim: FixClaimCheck["kind"] | "accepted" | null;
  /** The reply was read back from the code host as published. `null`: the read failed. */
  readonly replyPublished: boolean | null;
}

/**
 * Decides whether the host resolves a review thread.
 *
 * Invariant: the host resolves a thread only when the fixer asked for it,
 * the claim behind the reply was verified, and the reply was read back as
 * published, visible to everyone. An unreadable or unpublished reply leaves
 * the thread open. `accepted` is for the merge gate, about a thread somebody
 * else resolved: the host never passes it to resolve one itself.
 */
export function decideThreadResolution(
  input: ThreadResolutionInput,
): { readonly resolve: true } | { readonly resolve: false; readonly reason: string } {
  if (!input.requested) return { resolve: false, reason: "not-requested" };
  if (input.claim !== "verified" && input.claim !== "accepted") {
    return { resolve: false, reason: input.claim === null ? "no-claim" : `claim-${input.claim}` };
  }
  if (input.replyPublished !== true) {
    return {
      resolve: false,
      reason: input.replyPublished === null ? "reply-unreadable" : "reply-unpublished",
    };
  }
  return { resolve: true };
}
