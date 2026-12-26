// Pure supply-chain checks for this repository. No dependencies and no IO:
// every function takes file text and returns findings, so the rules can be
// unit-tested with invented fixtures. `../check-supply-chain.mjs` is the thin
// shell that reads the files. The rules are stated in AGENTS.md ("Supply
// chain") and explained in docs/supply-chain.md.
import { checkAction, checkCompose, checkDockerfile, checkWorkflow } from "./ci.mjs";
import { checkCommands } from "./commands.mjs";
import { checkLockfile, checkNpmrc, checkPackageJson, checkPnpmSettings } from "./packages.mjs";
import { finding } from "./shared.mjs";

export { checkAction, checkCompose, checkDockerfile, checkWorkflow } from "./ci.mjs";
export { checkCommands } from "./commands.mjs";
export { checkLockfile, checkNpmrc, checkPackageJson, checkPnpmSettings } from "./packages.mjs";
export {
  BUILD_SCRIPT_ALLOW_LIST,
  MIN_RELEASE_AGE_MINUTES,
  RUNTIME_ALLOW_LIST,
  stripYamlComment,
} from "./shared.mjs";

const COMMAND_FILE =
  /(?:\.(?:md|markdown|ya?ml|sh|bash|zsh|ps1|cmd|bat|[cm]?js|ts)|(?:^|\/)package\.json)$/i;
const DOCKERFILE =
  /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[\w.-]+)?$|\.(?:Dockerfile|Containerfile)$/i;
const COMPOSE = /(?:^|\/)(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml$/i;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ACTION = /(?:^|\/)action\.ya?ml$/i;
const FOREIGN_LOCKFILE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;

/** Whether the shell needs to read this file (a repository-relative path with `/` separators). */
export function isRelevant(path) {
  if (path === "pnpm-lock.yaml" || /(?:^|\/)\.npmrc$/.test(path) || FOREIGN_LOCKFILE.test(path))
    return true;
  if (DOCKERFILE.test(path)) return true;
  // Test fixtures quote forbidden commands on purpose.
  return COMMAND_FILE.test(path) && !path.startsWith("test/");
}

/**
 * Runs every check over the repository's files (`path` relative to the root
 * with `/` separators). Missing required files are findings: the check fails
 * closed rather than pass a repository it cannot verify.
 */
export function checkRepository(files) {
  const out = [];
  const seen = new Set(files.map((file) => file.path));
  for (const required of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    if (!seen.has(required))
      out.push(finding(required, 1, "missing-file", `${required} is required`));
  }
  for (const { path, text } of files) {
    if (path === "package.json") out.push(...checkPackageJson(path, text));
    if (path === "pnpm-lock.yaml") out.push(...checkLockfile(path, text));
    if (path === "pnpm-workspace.yaml") out.push(...checkPnpmSettings(path, text));
    if (/(?:^|\/)\.npmrc$/.test(path)) out.push(...checkNpmrc(path, text));
    if (FOREIGN_LOCKFILE.test(path))
      out.push(finding(path, 1, "lockfile-source", "only pnpm-lock.yaml may be committed"));
    if (WORKFLOW.test(path)) out.push(...checkWorkflow(path, text));
    if (ACTION.test(path)) out.push(...checkAction(path, text));
    if (COMPOSE.test(path)) out.push(...checkCompose(path, text));
    if (DOCKERFILE.test(path)) out.push(...checkDockerfile(path, text));
    if (path !== "pnpm-lock.yaml" && isRelevant(path) && !FOREIGN_LOCKFILE.test(path))
      out.push(...checkCommands(path, text));
  }
  return out;
}
