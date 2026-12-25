import type { AllowList } from "./allowList.js";
import { EMPTY_ALLOW_LIST, parseAllowList } from "./allowList.js";
import type { SecretScanResult } from "./scan.js";
import { describeFinding, mergeScanResults, scanDiff, scanFile } from "./scan.js";

/**
 * The repository reads the scan command needs. An IO boundary: the real
 * implementation shells out to git, the fake in `test/fakes` is in memory.
 */
export interface ScanSource {
  /** Unified diff of what the current head adds relative to its merge base with `base`. */
  diffAgainst(base: string): string;
  /** Every tracked file path. */
  trackedFiles(): readonly string[];
  /** Text of a file in the working tree; null when it is missing, binary or unreadable. */
  readWorkingFile(path: string): string | null;
  /** Text of a file at a ref; null when the file does not exist there. */
  readFileAt(ref: string, path: string): string | null;
}

/** Where the dogfood allow-list lives in this repository. */
export const DEFAULT_ALLOW_FILE = "scripts/scan-secrets.allow.json";

/** What the command printed and how it ended. Exit 0: clean. 1: findings. 2: usage or configuration error. */
export interface ScanCommandResult {
  readonly exitCode: 0 | 1 | 2;
  readonly output: readonly string[];
}

const USAGE = [
  "usage: scan-secrets (--all | --base <ref>) [--allow-file <path>]",
  "  --all          scan every tracked file in the working tree",
  "  --base <ref>   scan only what the current head adds relative to <ref>;",
  "                 the allow-list is read from <ref>, never from the change",
];

type Mode = { readonly kind: "all" } | { readonly kind: "base"; readonly ref: string };

function parseArgs(argv: readonly string[]): { mode: Mode; allowFile: string } | null {
  let mode: Mode | null = null;
  let allowFile = DEFAULT_ALLOW_FILE;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--all" && mode === null) {
      mode = { kind: "all" };
    } else if (arg === "--base" && mode === null && next !== undefined && !next.startsWith("-")) {
      mode = { kind: "base", ref: next };
      i += 1;
    } else if (arg === "--allow-file" && next !== undefined) {
      allowFile = next;
      i += 1;
    } else {
      return null;
    }
  }
  return mode === null ? null : { mode, allowFile };
}

function loadAllowList(text: string | null): AllowList {
  if (text === null) return EMPTY_ALLOW_LIST;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("invalid secret-scan allow-list: not valid JSON");
  }
  return parseAllowList(data);
}

/**
 * Runs the repository secret scan. Pure apart from the reads it makes
 * through `source`.
 *
 * Invariants: in `--base` mode the allow-list comes from the base ref, so a
 * change cannot exempt itself; an unreadable or invalid allow-list is an
 * error (exit 2), never "allow everything" and never "allow nothing
 * silently"; the output names files, lines and rule ids only.
 */
export function runSecretScan(argv: readonly string[], source: ScanSource): ScanCommandResult {
  const args = parseArgs(argv);
  if (args === null) return { exitCode: 2, output: USAGE };

  let result: SecretScanResult;
  let scope: string;
  try {
    if (args.mode.kind === "base") {
      const allow = loadAllowList(source.readFileAt(args.mode.ref, args.allowFile));
      result = scanDiff(source.diffAgainst(args.mode.ref), allow);
      scope = "added lines";
    } else {
      const allow = loadAllowList(source.readWorkingFile(args.allowFile));
      const results: SecretScanResult[] = [];
      for (const path of source.trackedFiles()) {
        const content = source.readWorkingFile(path);
        if (content !== null) results.push(scanFile(path, content, allow, "existing"));
      }
      result = mergeScanResults(results);
      scope = "tracked files";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    return { exitCode: 2, output: [`secret scan could not run: ${message}`] };
  }

  const summary = `secret scan (${scope}): ${String(result.findings.length)} finding(s), ${String(result.suppressed)} allow-listed${result.incomplete === true ? "; content git calls binary was not scanned" : ""}`;
  if (result.findings.length === 0) return { exitCode: 0, output: [summary] };
  return {
    exitCode: 1,
    output: [
      ...result.findings.map(describeFinding),
      summary,
      "Remove the value and rotate the credential. A false positive is allow-listed on the base branch, with a reason.",
    ],
  };
}
