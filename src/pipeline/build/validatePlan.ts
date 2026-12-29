/** Host checks for a parsed plan, using facts read from the pinned base. Pure. */
import type { PlanAnswer } from "../types.js";
import { matchesGlob } from "../aiSkip.js";
import type { PlanFacts } from "./judgePlan.js";

export interface PlanFileFact {
  readonly path: string;
  readonly kind: "text" | "absent" | "unreadable";
  readonly text?: string;
  /** False for a symlink, special file, or path that escapes the checkout. */
  readonly confined: boolean;
}

export interface PlanHostFacts {
  readonly files: readonly PlanFileFact[];
  readonly protectedPaths: readonly string[];
}

/** The only file IO needed for plan validation; implementations must reject links outside checkout. */
export interface PlanCheckoutReader {
  read(path: string): Promise<PlanFileFact>;
}

/** Reads each distinct plan path through the injected checkout boundary. */
export async function readPlanFiles(
  reader: PlanCheckoutReader,
  paths: readonly string[],
): Promise<readonly PlanFileFact[]> {
  return Promise.all([...new Set(paths)].map((path) => reader.read(path)));
}

export interface ValidatedPlan {
  readonly facts: PlanFacts;
  /**
   * Why the plan cannot be used at all. Size and protected paths are not
   * here: `judgePlan` decides them, and a plan that is too big is split.
   */
  readonly refusalReasons: readonly string[];
  /** Quoted files that could not be read, so nothing is known about their quotes. Read them again. */
  readonly unread: readonly string[];
}

const normalise = (text: string): string => text.replace(/\r\n?/gu, "\n");

/** The lines without the spaces around them: the answer's quotes arrive trimmed, and code is indented. */
function linesOf(file: PlanFileFact | undefined): readonly string[] | null {
  if (file?.kind !== "text" || !file.confined || file.text === undefined) return null;
  return normalise(file.text)
    .split("\n")
    .map((line) => line.trim());
}

/** Whether the file has these lines, one after the other. */
function hasLines(lines: readonly string[], quote: string): boolean {
  const wanted = normalise(quote)
    .split("\n")
    .map((line) => line.trim());
  return lines.some((_, start) => wanted.every((line, n) => lines[start + n] === line));
}

const partPaths = (part: PlanAnswer["parts"][number]): string[] => [
  ...part.files,
  ...(part.test === undefined ? [] : [part.test.file]),
];

/** The files the plan would change, its tests included. */
export function changedPlanPaths(plan: PlanAnswer): string[] {
  return [
    ...plan.files,
    ...(plan.test === undefined ? [] : [plan.test.file]),
    ...plan.parts.flatMap(partPaths),
  ];
}

/** Every file the plan names, also those it only quotes. */
export function planPaths(plan: PlanAnswer): string[] {
  return [
    ...changedPlanPaths(plan),
    ...plan.evidence.map(({ file }) => file),
    ...(plan.rule === undefined ? [] : [plan.rule.file]),
  ];
}

/** Confirms every named file and exact evidence quote at the base commit. */
export function validatePlan(plan: PlanAnswer, host: PlanHostFacts): ValidatedPlan {
  const refusalReasons: string[] = [];
  const byPath = new Map(host.files.map((file) => [file.path, file]));
  const allPaths = planPaths(plan);
  for (const path of allPaths) {
    if (
      path.startsWith("/") ||
      path.startsWith("\\") ||
      /^[A-Za-z]:/u.test(path) ||
      path.split(/[\\/]/u).some((part) => part === ".." || part.toLowerCase() === ".git")
    )
      refusalReasons.push(`unsafe path: ${path}`);
    const file = byPath.get(path);
    if (file === undefined) refusalReasons.push(`path was not checked: ${path}`);
    else if (!file.confined) refusalReasons.push(`path leaves checkout: ${path}`);
  }
  const unread = new Set<string>();
  let holds = true;
  for (const item of plan.evidence) {
    const file = byPath.get(item.file);
    if (file === undefined || file.kind === "unreadable") unread.add(item.file);
    else if (linesOf(file)?.[item.line - 1] !== item.quote.trim()) holds = false;
  }
  const evidenceRead = unread.size === 0;
  if (plan.rule !== undefined) {
    const file = byPath.get(plan.rule.file);
    const lines = linesOf(file);
    if (file === undefined || file.kind === "unreadable") unread.add(plan.rule.file);
    else if (lines === null || !hasLines(lines, plan.rule.quote)) {
      refusalReasons.push(`rule quote does not match ${plan.rule.file}`);
    }
  }
  // A protected file may be quoted; it may not be changed.
  const protectedPath = changedPlanPaths(plan).some((path) =>
    host.protectedPaths.some((pattern) => matchesGlob(pattern.toLowerCase(), path.toLowerCase())),
  );
  const top = new Set(plan.files);
  for (const [index, part] of plan.parts.entries()) {
    if (part.files.some((path) => !top.has(path))) {
      refusalReasons.push(`part ${String(index + 1)} names a path outside the plan`);
    }
  }
  const firstEvidence = plan.evidence[0];
  const facts: PlanFacts = {
    premise: { ok: true, value: plan.premise },
    evidence:
      firstEvidence === undefined
        ? {
            ok: true,
            value: { file: "", line: 0, quote: "", holds: plan.premise === "still-true" },
          }
        : evidenceRead
          ? { ok: true, value: { ...firstEvidence, holds } }
          : { ok: false },
    unclear: { ok: true, value: plan.question !== undefined },
    needsApproval: { ok: true, value: plan.concerns.length > 0 },
    question: { ok: true, value: plan.question !== undefined },
    protectedPath: { ok: true, value: protectedPath },
    lines: { ok: true, value: plan.estimatedLines },
    files: { ok: true, value: new Set(changedPlanPaths(plan)).size },
    parts: {
      ok: true,
      value: plan.parts.map((part) => ({
        lines: part.estimatedLines,
        files: new Set(partPaths(part)).size,
      })),
    },
    approvalLabels: { ok: false },
    approval: { ok: true, value: null },
    digest: { ok: false },
  };
  return { facts, refusalReasons, unread: [...unread] };
}
