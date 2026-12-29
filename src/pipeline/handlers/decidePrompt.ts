/**
 * The context a read-only decision is handed, before any edit. Pure: text in, prompt out.
 * The fix handler renders it when `fix.decide_first` is on.
 */
import { renderPrompt } from "../prompts.js";
import type { RenderedPrompt } from "../prompts.js";
import type { Severity } from "../types.js";

/** One finding the decision is asked about. Its text is untrusted. */
export interface DecisionFindingBrief {
  readonly id: string;
  readonly severity: Severity;
  readonly path: string;
  /** Null when the finding names no line. Zero is a line and is shown. */
  readonly line: number | null;
  readonly text: string;
}

/** What a decision prompt is built from. No overlay: a rule counts only when the host finds it. */
export interface DecisionPromptInput {
  readonly findings: readonly DecisionFindingBrief[];
  /** Paths this pull request changes. Untrusted, and shown only as data. */
  readonly changedFiles: readonly string[];
  readonly template: string;
  readonly maxDataChars: number;
  readonly nonce: string;
}

function findingText(finding: DecisionFindingBrief): string {
  const where =
    finding.path === ""
      ? ""
      : ` ${finding.path}${finding.line === null ? "" : `:${String(finding.line)}`}`;
  return `${finding.id} [${finding.severity}]${where}\n${finding.text}`;
}

/**
 * Renders the decision prompt.
 *
 * Invariant: finding text and the changed-file list are untrusted and appear
 * only inside a data fence. The template comes first and carries no per-run
 * value. A block that does not fit is cut, and the host says so.
 */
export function renderDecisionPrompt(input: DecisionPromptInput): RenderedPrompt {
  return renderPrompt({
    template: input.template,
    data: [
      { kind: "findings", text: input.findings.map(findingText).join("\n\n") },
      { kind: "changed-files", text: input.changedFiles.join("\n") },
    ],
    maxDataChars: input.maxDataChars,
    run: {},
    nonce: input.nonce,
  });
}
