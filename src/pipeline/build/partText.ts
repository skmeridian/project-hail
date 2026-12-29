/** What Hail writes into the issue of one part of a split. */
import { createHash } from "node:crypto";
import type { BuildItem, BuildPartProgress } from "../../core/buildItems.js";
import type { PlanPart } from "../types.js";
import { field, name } from "./issueNoticeText.js";

/** Finds the issue of a part again. It names the repository by its id, so a rename changes nothing. */
export function partMarker(
  { repoId, issue }: Pick<BuildItem, "repoId" | "issue">,
  { round, number }: Pick<BuildPartProgress, "round" | "number">,
): string {
  const repo = createHash("sha256").update(repoId).digest("hex").slice(0, 8);
  return `hail.part-${repo}.${String(issue)}.${String(round)}.${String(number)}`;
}

/** The comment in which the code host keeps `marker`. */
export const markerLine = (marker: string): string => `<!-- ${marker} -->`;

const ANY_PART = /<!-- hail\.part-[0-9a-f]{8}(?:\.\d{1,16}){3} -->/u;

/** Whether a text carries the marker of some part. Who wrote it is another question. */
export const marksPart = (body: string): boolean => ANY_PART.test(body);

const MOST_FILES = 40;

/**
 * Title and body of the issue of one part. The words of the plan are bounded
 * and defused; the only live references are to Hail's own issues, and none of
 * them says that something is closed.
 */
export function partText(input: {
  readonly part: PlanPart;
  readonly number: number;
  readonly parentIssue: number;
  /** The issue of the part before it. */
  readonly waitsFor: number | null;
  readonly tags: readonly string[];
  readonly labelName: string;
}): { readonly title: string; readonly body: string } {
  const { part, tags, waitsFor } = input;
  const parent = `#${String(input.parentIssue)}`;
  const files = part.files.slice(0, MOST_FILES).map((file) => name(file));
  const more = part.files.length - files.length;
  const lines = [
    `Part ${String(input.number)} of ${parent}.`,
    waitsFor === null ? "" : `It starts when #${String(waitsFor)} is done.`,
    `What to do: ${field(part.change, tags, 4_000)}`,
    files.length === 0
      ? ""
      : `Files: ${files.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}.`,
    part.test === undefined
      ? ""
      : `The test that proves it: ${name(part.test.name)} in ${name(part.test.file)}.`,
    `To stop this part and those behind it, close this issue. To stop all of them, remove the ${name(input.labelName, 100)} label from ${parent}.`,
  ];
  return {
    title: `Part ${String(input.number)} of ${parent}: ${field(part.change, tags, 150)}`,
    body: lines.filter((line) => line !== "").join("\n\n"),
  };
}
