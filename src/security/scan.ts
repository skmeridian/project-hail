import type { AllowList } from "./allowList.js";
import { isAllowed, pragmaRules } from "./allowList.js";
import { parseUnifiedDiff } from "./diff.js";
import { baseName, matchesPath, normalisePath } from "./pathMatch.js";
import { ENV_FILE_RULE_ID, FORBIDDEN_FILE_RULE_ID, SECRET_RULES } from "./rules.js";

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
  /** File path with forward slashes. */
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

/** Lines are scanned in windows of this size so a huge line cannot make a pattern slow. */
const WINDOW = 8192;
const OVERLAP = 1024;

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

function windows(text: string): string[] {
  if (text.length <= WINDOW) return [text];
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += WINDOW - OVERLAP)
    parts.push(text.slice(at, at + WINDOW));
  return parts;
}

/** Ids of the rules that match this line, each at most once. Returns ids only; the matched text is dropped here. */
export function matchRules(text: string): string[] {
  const hits = new Set<string>();
  for (const part of windows(text)) {
    for (const rule of SECRET_RULES) {
      if (hits.has(rule.id)) continue;
      for (const match of part.matchAll(rule.pattern)) {
        let value: string | undefined = match[0];
        if (rule.groups.length > 0) {
          value = rule.groups.map((group) => match[group]).find((v) => v !== undefined);
        }
        if (value === undefined || value === "") continue;
        if (rule.accept !== undefined && !rule.accept(value, match)) continue;
        hits.add(rule.id);
        break;
      }
    }
  }
  return [...hits];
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
 * scanned on its own, so a secret that a later commit removes is found too.
 * A text that does not show all of the change gives an `incomplete` result.
 */
export function scanDiff(diff: string, allow: SecretScanPolicy): SecretScanResult {
  const parsed = parseUnifiedDiff(diff);
  const collector = new Collector(allow);
  for (const file of parsed.touched) collector.file(file.path, "added", file.commit);
  for (const { path, line, text, commit } of parsed.added) {
    collector.line(path, line, "added", text, commit);
  }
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

/**
 * One line for a notice or a log: path, line, rule id and the rule's
 * description. Built only from the finding, so it cannot contain the value.
 */
export function describeFinding(finding: SecretFinding): string {
  const rule = SECRET_RULES.find((candidate) => candidate.id === finding.ruleId);
  const what =
    rule?.description ??
    (finding.ruleId === FORBIDDEN_FILE_RULE_ID
      ? "file of a kind that must not be committed"
      : "environment file committed");
  const commit = finding.commit === undefined ? "" : ` (commit ${finding.commit.slice(0, 12)})`;
  return `${finding.path}:${String(finding.line)} [${finding.ruleId}] ${what}${commit}`;
}
