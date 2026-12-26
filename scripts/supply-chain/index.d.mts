// Types for index.mjs, so the unit tests are type-checked.

/** One rule violation, located by repository-relative file and 1-based line. */
export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

/** A repository file: `path` is relative to the root with `/` separators. */
export interface RepoFile {
  readonly path: string;
  readonly text: string;
}

export const RUNTIME_ALLOW_LIST: readonly string[];
export const BUILD_SCRIPT_ALLOW_LIST: readonly string[];
export const MIN_RELEASE_AGE_MINUTES: number;

export function stripYamlComment(line: string): string;
export function checkWorkflow(file: string, text: string): Finding[];
export function checkAction(file: string, text: string): Finding[];
export function checkCompose(file: string, text: string): Finding[];
export function checkDockerfile(file: string, text: string): Finding[];
export function checkPackageJson(file: string, text: string): Finding[];
export function checkLockfile(file: string, text: string): Finding[];
export function checkPnpmSettings(file: string, text: string): Finding[];
export function checkNpmrc(file: string, text: string): Finding[];
export function checkCommands(file: string, text: string): Finding[];
export function isRelevant(path: string): boolean;
export function checkRepository(files: readonly RepoFile[]): Finding[];
