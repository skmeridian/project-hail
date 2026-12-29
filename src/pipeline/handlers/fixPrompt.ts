/**
 * The context a fixer is handed. Pure: text in, prompt out.
 */
import { redact } from "../../util/redact.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { renderPrompt } from "../prompts.js";
import type { DataBlock, RenderedPrompt } from "../prompts.js";
import { identifySpecLines } from "../protocol/claims.js";
import type { Finding } from "../types.js";
import { testNames } from "./fixCheckStop.js";
import type { TestNames } from "./fixPorts.js";
import type { FixThread } from "./fixThreads.js";
import type { RoleSettings, TrustedInstructions } from "./ports.js";
import { repoInstructionParts } from "./repoInstructions.js";
import { fitDiff, splitDiff } from "./reviewPrompt.js";

/** A configured check that failed on commits the fixer already made, or the push policy that refused them. */
export interface FailedCheck {
  /** Set when the push policy refused the commits: `output` is then the host's own text. */
  readonly refusedPush?: true;
  /** The operator's name for the command. */
  readonly name: string;
  /** The end of what it printed. Untrusted. */
  readonly output: string;
  /** The operator's names of commands that failed and then passed on the same commit: not the fixer's to repair. */
  readonly unstable?: readonly string[];
  /** Tests of it that fail without the fixer's commits too, or only now and then. Untrusted names. */
  readonly notItsFault?: TestNames;
}

/** What a fix prompt is built from. */
export interface FixPromptInput {
  readonly pull: PullRequest;
  readonly headSha: string;
  /** The commit the checkout starts from, when it is not `headSha`: the host's merge of the base into it. */
  readonly startHead?: string;
  /** The tip of the base branch that merge brought in. */
  readonly mergedBase?: string;
  readonly files: readonly ChangedFile[];
  readonly diff: string;
  /** The findings to answer: blocking, and never a size finding. */
  readonly findings: readonly Finding[];
  /** The unresolved review threads, without the text of accounts that are not trusted. */
  readonly threads: readonly FixThread[];
  /** The redacted output of the failing checks (`readCheckLogs`); empty when no check is handed on. */
  readonly checkOutput: string;
  readonly instructions: TrustedInstructions;
  readonly settings: Pick<RoleSettings, "template" | "maxDataChars">;
  readonly nonce: string;
  /** The lines the fix may change, added plus removed; null when the host has no number. */
  readonly lineAllowance: number | null;
  /** Set when the fixer is asked to correct its own commits, which are in the checkout. */
  readonly failedCheck?: FailedCheck;
  /** The operator's name of the setup command that failed in the checkout. Never what it printed. */
  readonly failedSetup?: string;
}

const MAX_THREADS = 30;

/** The most of a prompt's data that the output of failing checks may take, in characters. */
export function checkOutputRoom(maxDataChars: number): number {
  return Math.floor(maxDataChars / 4);
}

/** An operator's name in the letters a run parameter may have. A name is free text in the configuration. */
function plainName(name: string): string {
  const plain = name.replace(/[^A-Za-z0-9._:/#@+=,-]+/gu, " ").trim();
  return plain.slice(0, 100).trim() || "setup";
}

function findingText(finding: Finding): string {
  const where = finding.file === undefined ? "" : ` ${finding.file}:${String(finding.line ?? 0)}`;
  return `${finding.id} [${finding.severity}]${where} ${finding.title}\n${finding.body}`;
}

function threadText(thread: FixThread, findings: readonly Finding[]): string {
  const where = thread.path === null ? "" : ` ${thread.path}:${String(thread.line ?? 0)}`;
  // A thread an external reviewer raised is a finding already: its text is not paid for twice.
  const listed = findings.some((finding) => finding.id === thread.id);
  const withheld = thread.withheldReplies;
  return [
    `thread ${thread.id}${where}`,
    thread.body === null
      ? "(withheld: the author is not trusted; do not answer this thread)"
      : listed
        ? "(the finding with this id)"
        : thread.body,
    ...thread.replies.map((reply) => `reply: ${reply}`),
    ...(withheld === 0 ? [] : [`(${String(withheld)} withheld replies)`]),
  ].join("\n");
}

/**
 * Renders the fixer's prompt.
 *
 * Invariants: the findings, check output, threads, diff and title are
 * untrusted (findings are model output, threads are people's comments, and
 * whatever runs in a check can print anything) and appear only as data
 * blocks; of a comment by an account that is not trusted there is no text at
 * all (`readableThreads`); the findings come first so a tight budget cuts the diff, which the
 * fixer can read in its checkout, before it cuts what must be answered; the
 * starting commit and the line allowance are host values; and the result nonce is always present.
 */
export function renderFixPrompt(input: FixPromptInput): RenderedPrompt {
  const { pull, settings } = input;
  const changed = input.files.map((file) => file.path);
  const fitted = fitDiff(changed, splitDiff(input.diff), Math.floor(settings.maxDataChars / 2));
  const { failedCheck } = input;
  const data: DataBlock[] = [
    // First: what it says is why there is another run at all.
    ...(failedCheck === undefined
      ? []
      : [
          {
            kind: "failed-host-check" as const,
            text: [
              ...(failedCheck.refusedPush === true
                ? []
                : [
                    `Command: ${failedCheck.name}`,
                    "It failed twice with your commits, and not in the same way without them.",
                  ]),
              ...(failedCheck.unstable ?? []).map(
                (name) => `Not yours, fails now and then on the same commit: ${name}`,
              ),
              ...(failedCheck.notItsFault === undefined
                ? []
                : [
                    `Not yours either, these tests fail without your commits too or only now and then: ${testNames(failedCheck.notItsFault)}`,
                  ]),
              // Whatever ran there can print a key from a file.
              redact(failedCheck.output),
            ].join("\n"),
            maxChars: checkOutputRoom(settings.maxDataChars),
          },
        ]),
    { kind: "findings", text: input.findings.map(findingText).join("\n\n") },
    { kind: "pr-title", text: pull.title, maxChars: 300 },
  ];
  if (input.checkOutput !== "") data.push({ kind: "check-output", text: input.checkOutput });
  if (input.threads.length > 0) {
    data.push({
      kind: "threads",
      text: input.threads
        .slice(0, MAX_THREADS)
        .map((thread) => threadText(thread, input.findings))
        .join("\n\n"),
      maxChars: 6_000,
    });
  }
  data.push({ kind: "diff", text: fitted.text, files: fitted.shown, omittedFiles: fitted.omitted });
  const rules = repoInstructionParts(input.instructions);
  return renderPrompt({
    template: settings.template,
    specLines: identifySpecLines(input.instructions.specLines),
    data,
    maxDataChars: settings.maxDataChars,
    run: {
      head: input.headSha,
      startHead: input.startHead ?? input.headSha,
      // The name says it: a line of explanation would be paid for in every other run.
      ...(input.mergedBase === undefined
        ? {}
        : { newestBaseAlreadyMergedIntoStartHead: input.mergedBase }),
      ...rules.run,
      ...(input.failedSetup === undefined
        ? {}
        : { failedSetupCommand: plainName(input.failedSetup) }),
      ...(input.lineAllowance === null ? {} : { maxChangedLines: String(input.lineAllowance) }),
    },
    nonce: input.nonce,
    ...rules.overlay,
  });
}
