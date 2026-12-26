/**
 * The context a conflict resolver is handed. Pure: text in, prompt out.
 */
import type { PullRequest } from "../../forge/types.js";
import { renderPrompt } from "../prompts.js";
import type { DataBlock, RenderedPrompt } from "../prompts.js";
import { identifySpecLines } from "../protocol/claims.js";
import { repoInstructionParts } from "./repoInstructions.js";
import type { RoleSettings, TrustedInstructions } from "./ports.js";
import type { LaidOutConflict } from "./syncPorts.js";

/** Lines shown around each conflict. The resolver has the whole file in its checkout. */
const CONTEXT_LINES = 20;

/** What a resolver's prompt is built from. */
export interface ResolvePromptInput {
  readonly pull: PullRequest;
  readonly headSha: string;
  /** The commit of the base branch that is merged. */
  readonly baseSha: string;
  readonly conflict: LaidOutConflict;
  readonly instructions: TrustedInstructions;
  readonly settings: Pick<RoleSettings, "template" | "maxDataChars">;
  readonly nonce: string;
}

/**
 * The conflicts of one file with a few lines around each. Left-out lines are
 * counted, never dropped in silence. A file without markers is shown whole:
 * one side deleted or renamed it.
 */
export function conflictExcerpt(text: string, headSha: string, baseSha: string): string {
  const lines = text.split(/\r?\n/u);
  const shown = new Set<number>();
  let opened: number | null = null;
  lines.forEach((line, at) => {
    if (/^<+ /u.test(line) && line.includes(headSha)) opened ??= at;
    if (opened === null || !/^>+ /u.test(line) || !line.includes(baseSha)) return;
    for (let near = opened - CONTEXT_LINES; near <= at + CONTEXT_LINES; near += 1) shown.add(near);
    opened = null;
  });
  if (shown.size === 0) return text;
  const out: string[] = [];
  let left = 0;
  const flush = (): void => {
    if (left > 0) out.push(`[${String(left)} line(s) without a conflict are not shown]`);
    left = 0;
  };
  lines.forEach((line, at) => {
    if (!shown.has(at)) {
      left += 1;
      return;
    }
    flush();
    out.push(line);
  });
  flush();
  return out.join("\n");
}

/** Names the lockfiles the host makes again after the agent, or nothing when none is in conflict. */
function lockfileBlock(lockfiles: readonly string[]): DataBlock[] {
  if (lockfiles.length === 0) return [];
  const text = `Lockfiles in conflict, which the host regenerates:\n${lockfiles.join("\n")}`;
  return [{ kind: "conflicts", text, maxChars: 4_000 }];
}

/**
 * Renders the resolver's prompt.
 *
 * Invariants: file names, both sides of every conflict, git's messages, the
 * branch names and the title are untrusted and appear only as data blocks;
 * the conflicts come first, so a tight budget cuts everything else before
 * them; the two commits are host values; and the result nonce is always
 * present.
 */
export function renderResolvePrompt(input: ResolvePromptInput): RenderedPrompt {
  const { pull, headSha, baseSha, conflict, settings, instructions } = input;
  const rules = repoInstructionParts(instructions);
  const data: DataBlock[] = conflict.files.map(({ path, text }) => ({
    kind: "conflicts",
    text: `${path}\n\n${text === null ? "[not text, not shown]" : conflictExcerpt(text, headSha, baseSha)}`,
    files: [path],
  }));
  data.push(
    { kind: "conflicts", text: conflict.account.join("\n"), maxChars: 4_000 },
    ...lockfileBlock(conflict.lockfiles),
    { kind: "pr-title", text: pull.title, maxChars: 300 },
    { kind: "branches", text: `${pull.headBranch}\n${pull.baseBranch}`, maxChars: 600 },
  );
  return renderPrompt({
    template: settings.template,
    specLines: identifySpecLines(instructions.specLines),
    data,
    maxDataChars: settings.maxDataChars,
    run: { head: headSha, base: baseSha, ...rules.run },
    nonce: input.nonce,
    ...rules.overlay,
  });
}
