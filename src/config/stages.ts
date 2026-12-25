import { anyReviewRequired, reviewStagesOf } from "./reviewStages.js";
import type { RepoConfig } from "./types.js";

/** One stage of a repository's process, and in plain words what it does there. */
export interface StageLine {
  readonly stage:
    | "internal review"
    | "external review"
    | "fixer"
    | "secret scan"
    | "vulnerability scan"
    | "merge";
  /** Host-written text built from fixed wording only. It never repeats a configured string. */
  readonly does: string;
}

/** Which stages run for one repository. */
export interface StageSummary {
  readonly slug: string;
  /** `live`, `shadow` or `off`, as resolved. */
  readonly mode: RepoConfig["mode"];
  /** One line per stage, in the order a pull request meets them. Empty for a repository that is `off`. */
  readonly stages: readonly StageLine[];
  /**
   * Why a worker that takes agent jobs is needed. `agents`: an internal review or a fix round can start.
   * `measure`: only an external review runs, and each change must still be measured with git first.
   */
  readonly needsAgentWorker: "agents" | "measure" | null;
}

/** What to do about agent jobs, for `hail config check` and the start of a worker that does not take them. */
const AGENT_WORKER_ADVICE =
  "Reviews and fixes run only on a worker started with --capabilities agent. " +
  "Without one, their jobs stay in the queue.";

/** The same for a repository that uses only an external review. Pure. */
function measureAdvice(slugs: readonly string[]): string {
  return (
    `${slugs.join(", ")}: only an external review runs here. Each change is measured with git before ` +
    "a reviewer is asked, so run one worker with --capabilities agent. Without one, no reviewer is asked."
  );
}

/** Every advice about agent jobs that applies to these repositories. Pure. */
export function agentWorkerAdvice(summaries: readonly StageSummary[]): string[] {
  const measured = summaries.filter(({ needsAgentWorker }) => needsAgentWorker === "measure");
  return [
    ...(summaries.some(({ needsAgentWorker }) => needsAgentWorker === "agents")
      ? [AGENT_WORKER_ADVICE]
      : []),
    ...(measured.length > 0 ? [measureAdvice(measured.map(({ slug }) => slug))] : []),
  ];
}

const REVIEW = {
  required: "required: it runs, and a merge needs its pass",
  advisory: "advisory: it runs and its verdict is posted, but it does not block a merge",
  off: "off: never runs",
} as const;

const MERGE = {
  direct: "Hail merges",
  "auto-merge": "Hail turns on the code host's auto-merge, and the code host merges",
  queue: "Hail adds the pull request to the merge queue, and the queue merges",
  manual: "a person merges; Hail says when the pull request is ready",
  "dry-run": "a person merges; Hail only logs what it would do",
} as const satisfies Record<RepoConfig["merge"]["mode"], string>;

/** True when the merge mode writes nothing by itself, so that a person makes the merge. */
export function personMerges(repo: Pick<RepoConfig, "merge">): boolean {
  return repo.merge.mode === "manual" || repo.merge.mode === "dry-run";
}

function fixerLine(repo: RepoConfig): string {
  if (repo.fix.enabled) return "on";
  const { internal, external } = reviewStagesOf(repo);
  return internal === "off" && external === "off"
    ? "off: never runs"
    : "off: never runs, so review findings go to a person";
}

function secretScanLine({ security }: RepoConfig): string {
  return security.secret_scan.scan_pull_requests
    ? "on: a merge needs a clean scan of every commit"
    : "off: pull requests are not scanned; what Hail pushes always is";
}

function vulnerabilityScanLine({ security }: RepoConfig): string {
  const { sources, required } = security.vulnerabilities;
  if (sources.length === 0) return "off: no source is configured, so nothing is scanned";
  return required
    ? "on: a merge needs a scan within policy"
    : "on: a hit blocks a merge, but a scan that fails does not";
}

/**
 * Which stages run for a repository and who merges, for `hail config check`.
 * Pure.
 *
 * Invariant: this is a reading of the settings that decide
 * (`reviewStagesOf`, `fix.enabled`, `security`, `merge.mode`), never a setting of its
 * own, so what it says cannot differ from what the handlers are given.
 */
export function stagesOf(repo: RepoConfig): StageSummary {
  const { slug, mode } = repo;
  if (mode === "off") return { slug, mode, stages: [], needsAgentWorker: null };
  const review = reviewStagesOf(repo);
  const unreviewed =
    !personMerges(repo) && !anyReviewRequired(review) ? ", with no review required" : "";
  return {
    slug,
    mode,
    needsAgentWorker:
      review.internal !== "off" || repo.fix.enabled
        ? "agents"
        : review.external !== "off"
          ? "measure"
          : null,
    stages: [
      { stage: "internal review", does: REVIEW[review.internal] },
      { stage: "external review", does: REVIEW[review.external] },
      { stage: "fixer", does: fixerLine(repo) },
      { stage: "secret scan", does: secretScanLine(repo) },
      { stage: "vulnerability scan", does: vulnerabilityScanLine(repo) },
      { stage: "merge", does: `${MERGE[repo.merge.mode]}${unreviewed}` },
    ],
  };
}

/** The `stages` block of the report: one entry per repository, then what the agent jobs of any of them need. */
export function formatStages(summaries: readonly StageSummary[]): string[] {
  const HEAD = {
    live: "",
    shadow: " (shadow: Hail decides and logs, and writes nothing)",
    off: " (off: Hail ignores this repository)",
  } as const;
  const lines = summaries.flatMap(({ slug, mode, stages }) => [
    `  ${slug}${HEAD[mode]}`,
    ...stages.map(({ stage, does }) => `    ${stage}: ${does}`),
  ]);
  return [...lines, ...agentWorkerAdvice(summaries).map((advice) => `  NOTE: ${advice}`)];
}
