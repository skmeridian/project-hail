import { matchesPath, normalisePath } from "./pathMatch.js";

/** What a risky change leads to. */
export type RiskAction = "require-human-approval" | "finding";

/**
 * A rule over the paths a pull request changes.
 * - `paths`: any changed file matches one of the patterns.
 * - `lockfile-only`: a lockfile changed and no dependency manifest did, so
 *   the resolved dependencies moved without a reviewable declaration.
 */
export type RiskRule =
  | {
      readonly id: string;
      readonly kind: "paths";
      readonly paths: readonly string[];
      readonly action: RiskAction;
      /** Severity of the finding raised when `action` is `finding`. Default `MAJOR`. */
      readonly severity?: RiskSeverity;
    }
  | {
      readonly id: string;
      readonly kind: "lockfile-only";
      readonly lockfiles: readonly string[];
      readonly manifests: readonly string[];
      readonly action: RiskAction;
      readonly severity?: RiskSeverity;
    };

/** Review severities a risky-change finding can carry. */
export type RiskSeverity = "BLOCKER" | "MAJOR" | "MINOR";

/** File names of dependency manifests across common ecosystems. */
export const DEPENDENCY_MANIFESTS: readonly string[] = [
  "package.json",
  "pnpm-workspace.yaml",
  "Cargo.toml",
  "pyproject.toml",
  "requirements*.txt",
  "go.mod",
  "Gemfile",
  "composer.json",
  "pom.xml",
  "build.gradle*",
  "*.csproj",
];
/** File names of dependency lockfiles across common ecosystems. */
export const DEPENDENCY_LOCKFILES: readonly string[] = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "packages.lock.json",
];

/**
 * The rules used when configuration gives none: changes to CI definitions
 * need a human approval; lockfile-only edits and dependency-manifest changes
 * raise a finding. Authentication and cryptography paths differ per
 * repository, so there is no default for them; add a `paths` rule.
 */
export const DEFAULT_RISK_RULES: readonly RiskRule[] = [
  {
    id: "ci-definition",
    kind: "paths",
    paths: [
      ".github/workflows/**",
      ".github/actions/**",
      ".gitea/workflows/**",
      ".forgejo/workflows/**",
      ".gitlab-ci.yml",
      ".gitlab/ci/**",
      "azure-pipelines*.yml",
      ".azure-pipelines/**",
      "bitbucket-pipelines.yml",
    ],
    action: "require-human-approval",
  },
  {
    id: "lockfile-only",
    kind: "lockfile-only",
    lockfiles: DEPENDENCY_LOCKFILES,
    manifests: DEPENDENCY_MANIFESTS,
    action: "finding",
  },
  { id: "dependency-manifest", kind: "paths", paths: DEPENDENCY_MANIFESTS, action: "finding" },
];

/** One rule that a pull request tripped, with the files that tripped it. */
export interface RiskyChange {
  readonly ruleId: string;
  readonly action: RiskAction;
  readonly severity: RiskSeverity;
  /** Matching changed paths, sorted. Untrusted text: sanitise before posting. */
  readonly paths: readonly string[];
}

/**
 * Applies the risky-change rules to the paths a pull request changes. Pure
 * and decided by rule alone, so no model is asked whether a change is risky.
 * The rules come from the base branch's configuration, never from the pull
 * request, so a change cannot relax the rules that judge it.
 */
export function evaluateRiskyChanges(
  changedPaths: readonly string[],
  rules: readonly RiskRule[],
): RiskyChange[] {
  const changed = [...new Set(changedPaths.map(normalisePath))].sort();
  const matching = (patterns: readonly string[]): string[] =>
    changed.filter((path) => patterns.some((pattern) => matchesPath(pattern, path)));
  const out: RiskyChange[] = [];
  for (const rule of rules) {
    let paths: string[];
    if (rule.kind === "paths") {
      paths = matching(rule.paths);
    } else {
      paths = matching(rule.manifests).length > 0 ? [] : matching(rule.lockfiles);
    }
    if (paths.length > 0)
      out.push({ ruleId: rule.id, action: rule.action, severity: rule.severity ?? "MAJOR", paths });
  }
  return out;
}
