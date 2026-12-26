import { baseName, matchesPath, normalisePath } from "./pathMatch.js";

/** What a risky change leads to. */
export type RiskAction = "require-human-approval" | "finding";

/**
 * A rule over the paths a pull request changes.
 * - `paths`: any changed file matches one of the patterns. With
 *   `ciScripts`, a changed file that the base branch's CI definitions call
 *   matches too.
 * - `lockfile-only`: a lockfile changed and its own manifest did not, so the
 *   resolved dependencies moved without a reviewable declaration. A manifest
 *   is a lockfile's own when it belongs to the same ecosystem (`pairs`) and
 *   sits in the lockfile's directory or below it (a workspace member).
 */
export type RiskRule =
  | {
      readonly id: string;
      readonly kind: "paths";
      readonly paths: readonly string[];
      readonly action: RiskAction;
      /** Severity of the finding raised when `action` is `finding`. Default `MAJOR`. */
      readonly severity?: RiskSeverity;
      /** True: files named in {@link RiskContext.ciScripts} match this rule as well. */
      readonly ciScripts?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "lockfile-only";
      readonly lockfiles: readonly string[];
      readonly manifests: readonly string[];
      /**
       * Lockfile name pattern to the manifest patterns of its ecosystem. A
       * lockfile no entry matches is paired with all of `manifests`.
       */
      readonly pairs?: Readonly<Record<string, readonly string[]>>;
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

/** Where the supported code hosts keep CI definitions. */
export const CI_DEFINITION_PATHS: readonly string[] = [
  ".github/workflows/**",
  ".github/actions/**",
  ".gitea/workflows/**",
  ".forgejo/workflows/**",
  ".gitlab-ci.yml",
  ".gitlab/ci/**",
  "azure-pipelines*.yml",
  ".azure-pipelines/**",
  "bitbucket-pipelines.yml",
];

/** One file in each of those places. */
const CI_SAMPLES = CI_DEFINITION_PATHS.map((path) =>
  path.replace("**", "ci.yml").replaceAll("*", ""),
);

/** Whether a rule with these patterns watches CI definitions: all in one place, or a single one. */
export function watchesCiDefinitions(patterns: readonly string[]): boolean {
  return patterns.some(
    (pattern) =>
      CI_SAMPLES.some((file) => matchesPath(pattern, file)) ||
      CI_DEFINITION_PATHS.some((place) => matchesPath(place, pattern)),
  );
}

/** Whether a rule needs to know which changed files the CI definitions of the base branch call. */
export function needsCiScripts(rule: RiskRule): boolean {
  return (
    rule.action === "require-human-approval" && rule.kind === "paths" && rule.ciScripts === true
  );
}

const NODE_MANIFESTS: readonly string[] = ["package.json", "pnpm-workspace.yaml"];
const PYTHON_MANIFESTS: readonly string[] = ["pyproject.toml"];

/** Which manifests declare what each lockfile resolves. */
export const LOCKFILE_MANIFESTS: Readonly<Record<string, readonly string[]>> = {
  "package-lock.json": NODE_MANIFESTS,
  "npm-shrinkwrap.json": NODE_MANIFESTS,
  "pnpm-lock.yaml": NODE_MANIFESTS,
  "yarn.lock": NODE_MANIFESTS,
  "Cargo.lock": ["Cargo.toml"],
  "poetry.lock": PYTHON_MANIFESTS,
  "uv.lock": PYTHON_MANIFESTS,
  "go.sum": ["go.mod"],
  "Gemfile.lock": ["Gemfile"],
  "composer.lock": ["composer.json"],
  "packages.lock.json": ["*.csproj"],
};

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
    paths: CI_DEFINITION_PATHS,
    action: "require-human-approval",
    ciScripts: true,
  },
  {
    id: "lockfile-only",
    kind: "lockfile-only",
    lockfiles: DEPENDENCY_LOCKFILES,
    manifests: DEPENDENCY_MANIFESTS,
    pairs: LOCKFILE_MANIFESTS,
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

/** A changed file. A rename or a copy names the path it came from. */
export interface ChangedPath {
  readonly path: string;
  /** The path before a rename. Both paths count as changed. */
  readonly previousPath?: string;
}

/** What the host knows besides the changed paths. */
export interface RiskContext {
  /**
   * Repository paths that the CI definitions ON THE BASE BRANCH call (see
   * {@link scriptsCalledByCi}). Read at the base so a pull request cannot
   * take a script off the list that judges it.
   */
  readonly ciScripts?: readonly string[];
}

function directory(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut + 1);
}

/** The manifest patterns that pair with one lockfile under a rule. */
function manifestsFor(
  rule: Extract<RiskRule, { kind: "lockfile-only" }>,
  lockfile: string,
): readonly string[] {
  for (const [pattern, manifests] of Object.entries(rule.pairs ?? {})) {
    if (matchesPath(pattern, baseName(lockfile))) return manifests;
  }
  return rule.manifests;
}

/**
 * Applies the risky-change rules to the paths a pull request changes. Pure
 * and decided by rule alone, so no model is asked whether a change is risky.
 * The rules come from the base branch's configuration, never from the pull
 * request, so a change cannot relax the rules that judge it.
 *
 * Invariants:
 * - A renamed file is judged at both of its paths: moving a file out of a
 *   risky location, or into one, is a change to that location.
 * - A lockfile change is excused only by a change to its own manifest: same
 *   ecosystem, in the lockfile's directory or below. A manifest elsewhere,
 *   or of another ecosystem, excuses nothing.
 */
export function evaluateRiskyChanges(
  changedPaths: readonly (string | ChangedPath)[],
  rules: readonly RiskRule[],
  context: RiskContext = {},
): RiskyChange[] {
  const all = changedPaths.flatMap((entry) =>
    typeof entry === "string"
      ? [entry]
      : [entry.path, ...(entry.previousPath === undefined ? [] : [entry.previousPath])],
  );
  const changed = [...new Set(all.map(normalisePath))].sort();
  const matching = (patterns: readonly string[]): string[] =>
    changed.filter((path) => patterns.some((pattern) => matchesPath(pattern, path)));
  const called = new Set((context.ciScripts ?? []).map(normalisePath));
  const out: RiskyChange[] = [];
  for (const rule of rules) {
    let paths: string[];
    if (rule.kind === "paths") {
      const direct = new Set(matching(rule.paths));
      paths = changed.filter(
        (path) => direct.has(path) || (rule.ciScripts === true && called.has(path)),
      );
    } else {
      const manifests = matching(rule.manifests);
      paths = matching(rule.lockfiles).filter((lockfile) => {
        const own = manifestsFor(rule, lockfile);
        const home = directory(lockfile);
        return !manifests.some(
          (manifest) =>
            manifest.startsWith(home) && own.some((pattern) => matchesPath(pattern, manifest)),
        );
      });
    }
    if (paths.length > 0)
      out.push({ ruleId: rule.id, action: rule.action, severity: rule.severity ?? "MAJOR", paths });
  }
  return out;
}

const SCRIPT_TOKEN =
  /(?:^|[\s"'`=(:;&|])((?:\.{1,2}[\\/])?[\w.@-]+(?:[\\/][\w.@-]+)*\.(?:sh|bash|zsh|ps1|psm1|cmd|bat|py|rb|pl|js|mjs|cjs|ts|mts|cts))(?=$|[\s"'`);&|])/gu;
const TASK_RUNNERS: readonly (readonly [RegExp, string])[] = [
  [/(?:^|[\s;&|(])make(?:\s|$)/u, "Makefile"],
  [/(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s/u, "package.json"],
  [/(?:^|[\s;&|(])just(?:\s|$)/u, "justfile"],
];

/**
 * The repository files that CI definitions call: script paths written in
 * them (`./scripts/release.sh`, `python tools/build.py`), and the task file
 * behind a task runner they invoke (`make` means `Makefile`, a package
 * manager means `package.json`). Paths are resolved from the repository
 * root and from the definition's own directory, since either may be meant.
 *
 * This reads text, it does not run a workflow engine: it can list a file
 * that is never called and it cannot see a path built at run time. Both err
 * towards asking a person. Accepts `\n` and `\r\n`.
 *
 * @param definitions CI definition files as read from the BASE branch.
 */
export function scriptsCalledByCi(
  definitions: readonly { readonly path: string; readonly text: string }[],
): string[] {
  const found = new Set<string>();
  for (const definition of definitions) {
    const home = directory(normalisePath(definition.path));
    for (const line of definition.text.split(/\r\n|\r|\n/u)) {
      for (const [pattern, file] of TASK_RUNNERS) if (pattern.test(line)) found.add(file);
      for (const match of line.matchAll(SCRIPT_TOKEN)) {
        const token = normalisePath(match[1] ?? "");
        if (token === "" || token.startsWith("../")) continue;
        found.add(token);
        if (home !== "") found.add(`${home}${token}`);
      }
    }
  }
  return [...found].sort();
}
