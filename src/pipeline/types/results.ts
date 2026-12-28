/** The line that opens an agent's structured result block. */
export const RESULT_BEGIN = "HAIL-RESULT-BEGIN";
/** The line that closes an agent's structured result block. */
export const RESULT_END = "HAIL-RESULT-END";

/**
 * A review's conclusion. `unparseable` means no valid result block was found:
 * the review did not happen. It is never read as a pass, whatever the prose,
 * the exit code or the silence around it.
 */
export type Verdict = "pass" | "changes" | "unparseable";

/** How much a finding matters. `BLOCKER` and `MAJOR` make the verdict `changes`; `MINOR` does not. */
export type Severity = "BLOCKER" | "MAJOR" | "MINOR";

/** One thing a reviewer found. All text is model output: untrusted, guarded before posting. */
export interface Finding {
  /** Stable within one review (`F1`, `F2`); dispositions refer to it. */
  readonly id: string;
  readonly severity: Severity;
  readonly title: string;
  readonly body: string;
  readonly file?: string;
  readonly line?: number;
  readonly category?: string;
  /** Computed by the host, never by the model; lets a finding be recognised across rounds. */
  readonly fingerprint?: FindingFingerprint;
}

/** Where a finding came from. Internal and external findings are never merged into one. */
export type FindingSource = "internal" | "external";

/**
 * A host-computed identity for a finding that survives rewording of the body
 * and small line shifts, so the loop can see "the same finding came back" and
 * park for a human instead of fixing in circles.
 */
export interface FindingFingerprint {
  readonly source: FindingSource;
  /** Repository-relative path with `/` separators, or null for a finding about no file. */
  readonly path: string | null;
  /** The reported line, or null. Two findings match when their lines are within the window. */
  readonly line: number | null;
  /** A hash of {@link normaliseFindingTitle} applied to the title. */
  readonly titleHash: string;
}

/** Lines of drift within which two findings on the same path are still the same finding. */
export const FINGERPRINT_LINE_WINDOW = 5;

/** The title form that is hashed: lower case, punctuation and digits dropped, whitespace collapsed. Pure. */
export function normaliseFindingTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when two fingerprints name the same finding. Never true across
 * sources: an external reviewer's finding and an internal one stay separate
 * even when path, line and title agree, because closing one must not close
 * the other.
 */
export function sameFinding(
  a: FindingFingerprint,
  b: FindingFingerprint,
  lineWindow: number = FINGERPRINT_LINE_WINDOW,
): boolean {
  if (a.source !== b.source || a.path !== b.path || a.titleHash !== b.titleHash) return false;
  if (a.line === null || b.line === null) return a.line === b.line;
  return Math.abs(a.line - b.line) <= lineWindow;
}

/** What a reviewer hands back. */
export interface ReviewResult {
  readonly verdict: Exclude<Verdict, "unparseable">;
  /** The commit that was reviewed. The host rejects a result naming any other commit. */
  readonly head: string;
  readonly summary: string;
  readonly findings: readonly Finding[];
  /** The run that produced the result. The host rejects a result naming any other run. */
  readonly runId?: string;
}

/**
 * What the fixer says it did about one finding.
 * - `fixed`: changed in commit `sha`, optionally with the test that proves it.
 * - `declined`: deliberately not changed, citing the `Spec:` line that justifies it.
 *   The host accepts it only when `specRef` matches a trusted `Spec:` line in
 *   force; otherwise the finding stays open. A model cannot decline on its own word.
 * - `deferred`: left for later, with a note and a `tracking` reference (an
 *   issue the host can read). The host rejects a deferral without one.
 * - `no-change`: the fixer would not edit this repository. `ground` says why.
 *   `source` is a file here that shows it. The host checks that file and
 *   leaves the finding open. A decline still needs a maintainer instruction.
 */
export type NoChangeGround = "not-ours" | "needs-person" | "repo-rule" | "not-a-problem";

export type Disposition =
  | {
      readonly finding: string;
      readonly kind: "fixed";
      readonly sha: string;
      /** The file of the test that proves it. */
      readonly test?: string;
      /** That test's own name, as its runner reports it. Without it nothing can be verified. */
      readonly testName?: string;
    }
  | {
      readonly finding: string;
      readonly kind: "declined";
      readonly reason: string;
      readonly specRef: string;
    }
  | {
      readonly finding: string;
      readonly kind: "deferred";
      readonly note: string;
      /** Where the deferred work is tracked. Optional in the type for contract v1 results; required by the host. */
      readonly tracking?: string;
    }
  | {
      readonly finding: string;
      readonly kind: "no-change";
      readonly ground: NoChangeGround;
      /** Why, and who or what has to act. The fixer's own words. */
      readonly reason: string;
      /** A file in this repository that shows why the change does not belong here. */
      readonly source: string;
    };

/**
 * What the host found when it checked a `fixed` claim by running it. A claim
 * is `verified` only when the commit is one of the pull request's own, the
 * named test exists there, the runner reports that very test as run, and it
 * passed. This is evidence, not proof: the pull request's code runs in it.
 *
 * `infra-error` is a third outcome, not a failure: the suite did not load or
 * timed out. The thread stays open and the fixer is neither failed nor retried.
 */
export type FixClaimCheck =
  | {
      readonly kind: "verified";
      readonly finding: string;
      readonly sha: string;
      /** Always at least 1: a filter that matches nothing exits 0 and is not a pass. */
      readonly testsRun: number;
      /** True when the test was also shown to fail without the fix. Optional evidence. */
      readonly failedFirst?: boolean;
    }
  | {
      readonly kind: "refuted";
      readonly finding: string;
      readonly why:
        "sha-not-on-branch" | "test-missing" | "test-not-found" | "no-tests-ran" | "test-failed";
      readonly detail: string;
    }
  /** Nothing to check it with: a normal outcome. The finding stays open for a person. */
  | { readonly kind: "unproven"; readonly finding: string; readonly detail: string }
  | { readonly kind: "infra-error"; readonly finding: string; readonly detail: string };

/**
 * What the host made of one finding after a fix round: the check of a claimed
 * fix, the answer to a decline (`accepted`, `rejected`), a deferral, a
 * no-change the host left open (`left-open`), or no answer at all. Stored as
 * `judged` in the `fix-claims` record, so the names are a stable contract. A
 * new one must say in the no-progress detector (`COUNTS_AS`) how it counts;
 * the type check fails until it does.
 */
export type ClaimJudgement =
  FixClaimCheck["kind"] | "accepted" | "rejected" | "deferred" | "left-open" | "unanswered";

/** A reply the fixer wants posted in a review thread. The host posts it; the agent cannot. */
export interface ThreadReplyRequest {
  readonly threadId: string;
  readonly body: string;
  /**
   * True: the fixer CLAIMS the thread is answered. It is a claim, never an
   * instruction. The host resolves the thread only when all of these hold:
   * the reply was re-read from the code host as published (not pending); the
   * fix the reply rests on was verified ({@link FixClaimCheck} `verified`, or
   * a `declined` disposition accepted against a trusted `Spec:` line); and
   * the thread was not opened by an external reviewer, unless that
   * reviewer's policy allows the host to resolve its threads. Otherwise the
   * reply is posted and the thread stays open.
   */
  readonly resolves: boolean;
}

/**
 * What a fixer hands back. These are claims: the host inspects the workspace
 * and verifies commits, checks and evidence itself before it pushes anything.
 */
export interface FixResult {
  readonly summary: string;
  /** Commits the fixer says it made, oldest first. */
  readonly commits: readonly string[];
  readonly dispositions: readonly Disposition[];
  /** Commands the fixer ran and what they showed. The host re-runs the configured checks regardless. */
  readonly evidence: readonly { readonly command: string; readonly outcome: string }[];
  readonly threadReplies: readonly ThreadReplyRequest[];
  /**
   * The head the fixer started from. The host refuses to push unless its own
   * record of the run's starting head agrees and the new head descends from it.
   */
  readonly startHead?: string;
  /** The run that produced the result. The host rejects a result naming any other run, so a stale file is never applied. */
  readonly runId?: string;
}

/** What a conflict resolver hands back. */
export interface ResolveResult {
  readonly resolved: boolean;
  readonly summary: string;
  /** Files whose conflicts were resolved by judgment (not regenerated). */
  readonly files: readonly string[];
  /**
   * What it chose for a conflict without markers, such as a file only one
   * side deleted. The files alone do not show that somebody chose.
   */
  readonly choices: readonly { readonly path: string; readonly choice: "keep" | "delete" }[];
  /** Why it could not resolve, when not `resolved`. */
  readonly reason?: string;
}

/** A test a plan or a build names. `file` is inside the repository; `name` is what the runner prints. */
export interface ProvingTest {
  readonly file: string;
  readonly name: string;
}

/**
 * A proving test the builder names. `needsAddedModule` is true when the test
 * needs a module this build adds, so it cannot load on the base commit.
 */
export interface BuiltTest extends ProvingTest {
  readonly needsAddedModule: boolean;
}

/** How much of the issue the repository already does, as the planner claims it. */
export type PlanPremise = "still-true" | "partly-done" | "already-done";

/**
 * One line the planner quotes so the host can compare it with the base commit.
 * The parser checks the shape only.
 */
export interface PlanEvidence {
  readonly file: string;
  /** 1-based line number in `file`. */
  readonly line: number;
  /** Text the planner says is at that line. */
  readonly quote: string;
}

/** A concern the planner may name. It can only add a question about one. */
export type PlanConcern = "money" | "art" | "legal" | "security" | "approval";

/**
 * Why a plan or a part names no proving test.
 * `documentation`: the change is documentation only.
 * `unknown`: there is no test yet, and the plan's `question` is set.
 */
export type NoTestReason = "documentation" | "unknown";

/** One smaller change, when a plan does not fit one pull request. */
export interface PlanPart {
  readonly change: string;
  readonly files: readonly string[];
  /** Absent when `noTest` is set. */
  readonly test?: ProvingTest;
  /** Why there is no test. Absent when `test` is set. */
  readonly noTest?: NoTestReason;
  readonly estimatedLines: number;
}

/** A written rule an issue asks to break, quoted from a file in the repository. */
export interface PlanRule {
  readonly file: string;
  readonly quote: string;
}

/**
 * What the planner hands back for one issue. A claim: the host decides what
 * to do with it. Nothing calls the planner yet.
 */
export interface PlanAnswer {
  /**
   * What will change, in plain words, or what could be established before a
   * question. For `already-done`, exactly `nothing to change`.
   */
  readonly change: string;
  /** Empty when `premise` is `already-done`. */
  readonly files: readonly string[];
  /**
   * Absent when `noTest` is set, and when `premise` is `already-done`.
   * `already-done` has neither `test` nor `noTest`.
   */
  readonly test?: ProvingTest;
  /**
   * Why `test` is absent. Absent when `test` is set, and when `premise` is
   * `already-done`.
   */
  readonly noTest?: NoTestReason;
  /** Changed lines, added plus removed. `0` when `premise` is `already-done`. */
  readonly estimatedLines: number;
  /** Empty when one pull request can hold the change, and when `premise` is `already-done`. */
  readonly parts: readonly PlanPart[];
  /** The one thing a person must decide. Absent when nothing blocks on a person. */
  readonly question?: string;
  /** Set only together with `question`, when a written rule forbids the change. */
  readonly rule?: PlanRule;
  /**
   * `still-true`: the issue still needs the work. `partly-done`: `change`
   * covers only what is missing, and `evidence` shows what is already there.
   * `already-done`: there is no further work, `change` is `nothing to change`,
   * `files` and `parts` are empty, `estimatedLines` is 0, and `evidence`
   * shows that.
   */
  readonly premise: PlanPremise;
  /**
   * Empty unless a line is quoted. Non-empty when `premise` is `partly-done`
   * or `already-done`.
   */
  readonly evidence: readonly PlanEvidence[];
  /** Empty when the plan names no concern. */
  readonly concerns: readonly PlanConcern[];
}

/** What the builder says became of the accepted plan. */
export type BuildOutcome = "built" | "blocked" | "too-large" | "no-change";

/** Whether the accepted plan is done. Required on every build result. */
export type BuildCompletion = "full" | "partial";

/**
 * What the builder hands back. A claim: the host checks the workspace before
 * it pushes. Nothing calls the builder yet.
 */
export interface BuildAnswer {
  readonly outcome: BuildOutcome;
  /**
   * `full` when nothing remains: `leftOut` is empty, and the outcome is
   * `built` or `no-change`. For `no-change`, `full` means nothing needed
   * doing. `partial` when work remains. `built` and `no-change` then name it
   * in `leftOut`. `blocked` and `too-large` are `partial`.
   */
  readonly completion: BuildCompletion;
  /**
   * What the builder reports. For `blocked`, `too-large` and `no-change`, why,
   * and that an earlier commit exists when one does. The host does not read a
   * commit as the outcome.
   */
  readonly summary: string;
  /** Empty when the change is documentation only, or when nothing was built. */
  readonly tests: readonly BuiltTest[];
  /**
   * What was not done. Empty when `completion` is `full`. Non-empty when
   * `built` or `no-change` is `partial`.
   */
  readonly leftOut: readonly string[];
}

/** The role a result block belongs to. The planner and the builder are parsed apart from these. */
export type ResultRole = "review" | "fix" | "resolve";

/**
 * The outcome of extracting a result block from an agent's final answer.
 * Exactly one well-formed, schema-valid block is a result; none, several or
 * an invalid one is not, and the step counts as not having happened.
 */
export type ParsedResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly why: "missing" | "multiple" | "invalid";
      readonly detail: string;
    };

/** What a decision can say yes to and prove. */
export type DecisionClaim = "elsewhere" | "person" | "rule";

/** One passage named as evidence, for one ground. */
export interface DecisionPassage {
  /** The ground it is given for. It proves no other. */
  readonly for: DecisionClaim;
  /** A repository path, or empty when the passage names none. */
  readonly source: string;
  /** A passage copied from that file, or empty. */
  readonly quote: string;
}

/**
 * What a read-only decision says about one finding, before any edit.
 * `wrong` is recorded and never withholds the finding.
 */
export interface DecisionAnswer {
  readonly id: string;
  /** The main remedy, one line. */
  readonly remedy: string;
  readonly elsewhere: boolean;
  readonly person: boolean;
  readonly rule: boolean;
  readonly wrong: boolean;
  /** Up to three passages. The parser drops a fourth and anything after it. */
  readonly evidence: readonly DecisionPassage[];
  /** Why, when a ground is claimed. May be empty. */
  readonly reason: string;
}

/** Why one asked finding has no decision. */
export type DecisionMiss = "unreadable" | "duplicate" | "absent";

/** One finding's parsed decision, or the reason there is none. */
export type FindingDecision =
  | { readonly kind: "answer"; readonly answer: DecisionAnswer }
  | { readonly kind: "none"; readonly why: DecisionMiss };

/** Why a parsed answer does not withhold the finding. */
export type DecisionWhy = "no-ground" | "source" | "quote" | "missing" | "unreadable" | "not-found";

/** A no-change ground a proven decision can name. `not-a-problem` is never one: `wrong` does not withhold. */
export type DecisionGround = Exclude<NoChangeGround, "not-a-problem">;

/** A passage that stood for the chosen ground. */
export interface StandingPassage {
  readonly source: string;
  readonly quote: string;
  /** The whole lines of the file, at the head, that the quote stands in: a quote can leave out a "not". */
  readonly lines: string;
  /** Whether this pull request changes that file. Reported, never a gate. */
  readonly changedHere: boolean;
  /** Whether this pull request adds that file. The notice says so. */
  readonly newHere: boolean;
}

/**
 * What the host makes of one parsed answer against the files it read.
 * `elsewhere` is `not-ours`, `person` is `needs-person`, `rule` is `repo-rule`.
 * `passages` lists only the passages that stood for `ground`.
 */
export type DecisionJudgement =
  | {
      readonly withheld: true;
      readonly ground: DecisionGround;
      /** Only the passages that stood for `ground`, in the order given. */
      readonly passages: readonly StandingPassage[];
      readonly reason: string;
    }
  | { readonly withheld: false; readonly why: DecisionWhy };

/** One row per finding the host asked about, in that order. */
export interface DecisionParse {
  readonly findings: readonly { readonly id: string; readonly decision: FindingDecision }[];
}

/** One named file, as the host read it at the two commits. */
export interface DecisionFile {
  /** Repository path, as the passage named it. */
  readonly path: string;
  /** The file at the head commit. Null when it could not be read. */
  readonly head: string | null;
  /** The file at the base commit. Null when it could not be read, or did not exist (`newHere`). */
  readonly base: string | null;
  /** True only when the host knows that the file did not exist at the base commit. */
  readonly newHere: boolean;
  /** Whether this pull request changes the file. */
  readonly changedHere: boolean;
}
