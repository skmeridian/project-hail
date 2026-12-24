import type { AllowList } from "./allowList.js";
import { isAllowed, pragmaRules } from "./allowList.js";
import { parseUnifiedDiff } from "./diff.js";
import { baseName, normalisePath } from "./pathMatch.js";
import { ENV_FILE_RULE_ID, SECRET_RULES } from "./rules.js";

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
}

/** The outcome of one scan. */
export interface SecretScanResult {
  /** Hits that are not allow-listed, in file and line order. */
  readonly findings: readonly SecretFinding[];
  /** How many hits the allow-list or an inline pragma suppressed. */
  readonly suppressed: number;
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
  constructor(private readonly allow: AllowList) {}

  report(ruleId: string, path: string, line: number, origin: LineOrigin, text: string): void {
    const pragma =
      this.allow.inlinePragma && origin === "existing" && pragmaRules(text).includes(ruleId);
    if (pragma || isAllowed(this.allow, ruleId, path)) {
      this.suppressed += 1;
      return;
    }
    this.findings.push({ ruleId, path, line, origin });
  }

  line(path: string, line: number, origin: LineOrigin, text: string): void {
    for (const ruleId of matchRules(text)) this.report(ruleId, path, line, origin, text);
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
 */
export function scanDiff(diff: string, allow: AllowList): SecretScanResult {
  const parsed = parseUnifiedDiff(diff);
  const collector = new Collector(allow);
  for (const path of parsed.files) {
    if (isEnvFile(path)) collector.report(ENV_FILE_RULE_ID, path, 1, "added", "");
  }
  for (const added of parsed.added) collector.line(added.path, added.line, "added", added.text);
  return collector.result();
}

/**
 * Scans the whole content of one file. The caller states where the lines
 * come from: use `existing` only for content read from the base branch or an
 * already-trusted tree. Accepts `\n` and `\r\n`.
 */
export function scanFile(
  path: string,
  content: string,
  allow: AllowList,
  origin: LineOrigin,
): SecretScanResult {
  const file = normalisePath(path);
  const collector = new Collector(allow);
  if (isEnvFile(file)) collector.report(ENV_FILE_RULE_ID, file, 1, origin, "");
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
  };
}

/**
 * One line for a notice or a log: path, line, rule id and the rule's
 * description. Built only from the finding, so it cannot contain the value.
 */
export function describeFinding(finding: SecretFinding): string {
  const rule = SECRET_RULES.find((candidate) => candidate.id === finding.ruleId);
  const what = rule?.description ?? "environment file committed";
  return `${finding.path}:${String(finding.line)} [${finding.ruleId}] ${what}`;
}
