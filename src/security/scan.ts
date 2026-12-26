import type { AllowList } from "./allowList.js";
import { isAllowed, pragmaRules } from "./allowList.js";
import { parseUnifiedDiff } from "./diff.js";
import type { NewFile } from "./diff.js";
import { baseName, matchesPath, normalisePath } from "./pathMatch.js";
import {
  ENV_FILE_RULE_ID,
  FORBIDDEN_FILE_RULE_ID,
  SECRET_RULES,
  UNSCANNED_LINE_RULE_ID,
} from "./rules.js";
import type { SecretRule } from "./rules.js";

/**
 * Where a scanned line comes from. `added`: the change under scan introduces
 * it. `existing`: it is already on the base. Inline pragmas are honoured only
 * on `existing` lines.
 */
export type LineOrigin = "added" | "existing";

/**
 * One secret-scan hit. It says where and which rule, and NOTHING about the
 * matched text: no value, no excerpt, no hash of the value. A finding is
 * therefore safe to log, store and post.
 */
export interface SecretFinding {
  readonly ruleId: string;
  /** File path with forward slashes, or {@link COMMIT_OBJECT_PATH} for a line of the commit itself. */
  readonly path: string;
  /** 1-based line number in the scanned version of the file. */
  readonly line: number;
  readonly origin: LineOrigin;
  /**
   * The commit that added the line, when a history was scanned. The line
   * number is the one in that commit; the line may be gone from the head.
   */
  readonly commit?: string;
}

/**
 * What a scan is configured with: the allow-list plus file patterns that
 * must not be committed at all. Like the allow-list, it comes from the base
 * branch, never from the change under scan.
 */
export interface SecretScanPolicy extends AllowList {
  /** Globs of files reported as `forbidden-file` whatever they contain. Templates such as `.env.example` are exempt. */
  readonly forbiddenFiles?: readonly string[];
}

/** The outcome of one scan. */
export interface SecretScanResult {
  /** Hits that are not allow-listed, in file and line order. */
  readonly findings: readonly SecretFinding[];
  /** How many hits the allow-list or an inline pragma suppressed. */
  readonly suppressed: number;
  /**
   * Set when part of what was to be scanned could not be seen. Such a result
   * is never clean, whatever it found.
   */
  readonly incomplete?: true;
}

/** Stands in place of a file for a hit in a commit's message, names, e-mail addresses or other headers. */
export const COMMIT_OBJECT_PATH = "commit-message-or-header";
/** Stands in place of a file whose name itself looks like a secret, so that the name is not repeated. */
export const FILE_NAME_PATH = "name-of-a-new-file";

const ENV_FILE = /^\.env(?:\..+)?$/u;
const ENV_TEMPLATE = /\.(?:example|sample|template|dist|defaults)$/u;

/** True for `.env` and `.env.<name>` files that are not templates such as `.env.example`. */
export function isEnvFile(path: string): boolean {
  const name = baseName(path);
  return ENV_FILE.test(name) && !ENV_TEMPLATE.test(name);
}

/** The path-based rule a file trips by its name alone, or null. */
function fileRule(path: string, policy: SecretScanPolicy): string | null {
  if (isEnvFile(path)) return ENV_FILE_RULE_ID;
  if (ENV_TEMPLATE.test(baseName(path))) return null;
  const forbidden = (policy.forbiddenFiles ?? []).some((pattern) => matchesPath(pattern, path));
  return forbidden ? FORBIDDEN_FILE_RULE_ID : null;
}

/** True when the rule finds a secret in this line. */
function matches(rule: SecretRule, text: string): boolean {
  for (const match of text.matchAll(rule.pattern)) {
    const value =
      rule.groups.length === 0
        ? match[0]
        : rule.groups.map((group) => match[group]).find((one) => one !== undefined);
    if (value === undefined || value === "") continue;
    if (rule.accept === undefined || rule.accept(value, match)) return true;
  }
  return false;
}

/**
 * Ids of the rules that match this line, each at most once. Returns ids only;
 * the matched text is dropped here.
 *
 * Invariants: the line is scanned as a whole, because a secret that lies
 * across a cut would be missed. The regex engine gives up (`RangeError`) on
 * one match of several million characters; the line then has the id
 * `unscanned-line` as well, so it is never taken for clean.
 */
export function matchRules(text: string): string[] {
  const hits: string[] = [];
  let unscanned = false;
  for (const rule of SECRET_RULES) {
    try {
      if (matches(rule, text)) hits.push(rule.id);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      unscanned = true;
    }
  }
  return unscanned ? [...hits, UNSCANNED_LINE_RULE_ID] : hits;
}

class Collector {
  readonly findings: SecretFinding[] = [];
  suppressed = 0;
  constructor(private readonly allow: SecretScanPolicy) {}

  file(path: string, origin: LineOrigin, commit?: string): void {
    const ruleId = fileRule(path, this.allow);
    if (ruleId !== null) this.report(ruleId, path, 1, origin, "", commit);
  }

  report(
    ruleId: string,
    path: string,
    line: number,
    origin: LineOrigin,
    text: string,
    commit?: string,
  ): void {
    const pragma =
      this.allow.inlinePragma &&
      origin === "existing" &&
      pragmaRules(text, this.allow.pragmaTag).includes(ruleId);
    if (pragma || isAllowed(this.allow, ruleId, path)) {
      this.suppressed += 1;
      return;
    }
    this.findings.push({ ruleId, path, line, origin, ...(commit === undefined ? {} : { commit }) });
  }

  line(path: string, line: number, origin: LineOrigin, raw: string, commit?: string): void {
    // UTF-16 text shown byte by byte is ASCII with a NUL beside each character.
    const text = raw.replaceAll("\0", "");
    for (const ruleId of matchRules(text)) this.report(ruleId, path, line, origin, text, commit);
  }

  /** A line of a commit object. An allowance for files does not cover it, only one for the rule as a whole. */
  commitLine(commit: string, line: number, raw: string): void {
    for (const ruleId of matchRules(raw.replaceAll("\0", ""))) {
      if (this.allow.allow.some((entry) => entry.path === undefined && entry.rule === ruleId)) {
        this.suppressed += 1;
      } else {
        this.findings.push({ ruleId, path: COMMIT_OBJECT_PATH, line, origin: "added", commit });
      }
    }
  }

  /** The name of a new file. The finding does not repeat it: the name may be the secret. */
  name({ path, header, commit }: NewFile): void {
    for (const ruleId of matchRules(header)) {
      if (isAllowed(this.allow, ruleId, path)) this.suppressed += 1;
      else {
        const hit = { ruleId, path: FILE_NAME_PATH, line: 1, origin: "added" } as const;
        this.findings.push({ ...hit, ...(commit === undefined ? {} : { commit }) });
      }
    }
  }

  result(): SecretScanResult {
    return { findings: this.findings, suppressed: this.suppressed };
  }
}

/**
 * Scans the lines a unified diff adds. Every line is `added`, so inline
 * pragmas in the diff are ignored and only the base-branch allow-list can
 * suppress a hit. An environment file that the diff creates or changes is
 * reported once, whatever it contains.
 *
 * The text may be a history (see `parseUnifiedDiff`): every commit is then
 * scanned on its own, so a secret that a later commit removes is found too,
 * and so is one in a commit's message, names or headers where they are shown.
 * With `fileNames` the names of the files it creates are scanned as well.
 * A text that does not show all of the change gives an `incomplete` result.
 */
export function scanDiff(
  diff: string,
  allow: SecretScanPolicy,
  options: { readonly fileNames?: boolean } = {},
): SecretScanResult {
  const parsed = parseUnifiedDiff(diff);
  const collector = new Collector(allow);
  for (const file of parsed.touched) collector.file(file.path, "added", file.commit);
  for (const { path, line, text, commit } of parsed.added) {
    collector.line(path, line, "added", text, commit);
  }
  for (const { commit, line, text } of parsed.objects) collector.commitLine(commit, line, text);
  if (options.fileNames === true) for (const file of parsed.created) collector.name(file);
  return parsed.complete ? collector.result() : { ...collector.result(), incomplete: true };
}

/**
 * Scans the whole content of one file. The caller states where the lines
 * come from: use `existing` only for content read from the base branch or an
 * already-trusted tree. Accepts `\n` and `\r\n`.
 */
export function scanFile(
  path: string,
  content: string,
  allow: SecretScanPolicy,
  origin: LineOrigin,
): SecretScanResult {
  const file = normalisePath(path);
  const collector = new Collector(allow);
  collector.file(file, origin);
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    collector.line(file, i + 1, origin, raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  }
  return collector.result();
}

/** Merges scan results, keeping file and line order within each. */
export function mergeScanResults(results: readonly SecretScanResult[]): SecretScanResult {
  return {
    findings: results.flatMap((result) => result.findings),
    suppressed: results.reduce((sum, result) => sum + result.suppressed, 0),
    ...(results.some((result) => result.incomplete === true) ? { incomplete: true as const } : {}),
  };
}

const WITHOUT_PATTERN: Readonly<Record<string, string>> = {
  [FORBIDDEN_FILE_RULE_ID]: "file of a kind that must not be committed",
  [UNSCANNED_LINE_RULE_ID]:
    "line too long to scan for secrets: break it up, or allow-list the file if it is generated",
};

/**
 * One line for a notice or a log: path, line, rule id and the rule's
 * description. Built only from the finding, so it cannot contain the value.
 */
export function describeFinding(finding: Omit<SecretFinding, "origin">): string {
  const rule = SECRET_RULES.find((candidate) => candidate.id === finding.ruleId);
  const what = rule?.description ?? WITHOUT_PATTERN[finding.ruleId] ?? "environment file committed";
  const commit = finding.commit === undefined ? "" : ` (commit ${finding.commit.slice(0, 12)})`;
  return `${finding.path}:${String(finding.line)} [${finding.ruleId}] ${what}${commit}`;
}
