/** Host-written, bounded text for one child of a stored split plan. */
import type { PlanAnswer } from "../types.js";
import { createHash } from "node:crypto";
import type { BuildItem, BuildPartProgress } from "../../core/buildItems.js";
import { field, name } from "./issueNoticeText.js";

export function partMarkerFor(row: BuildItem, part: BuildPartProgress): string {
  const repo = createHash("sha256").update(row.repoId).digest("hex").slice(0, 8);
  return `hail.part-${repo}.${row.issue}.${part.round}.${part.number}`;
}

export function partText(input: {
  readonly plan: PlanAnswer;
  readonly number: number;
  readonly planIndex?: number;
  readonly parentIssue: number;
  readonly waitsFor: number | null;
  readonly tags: readonly string[];
}): { readonly title: string; readonly body: string } {
  const part = input.plan.parts[(input.planIndex ?? input.number) - 1];
  const change = field(part?.change ?? "Part details are unavailable.", input.tags, 500);
  const title = `[${String(input.number)}] ${change}`.slice(0, 240);
  const wait =
    input.waitsFor === null
      ? "This is the first part."
      : `This part waits for issue #${String(input.waitsFor)} to finish.`;
  return {
    title,
    body: [
      `This is part ${String(input.number)} of issue #${String(input.parentIssue)}.`,
      wait,
      "Work: " + change,
      `Planned files: ${
        part?.files
          .slice(0, 20)
          .map((file) => name(file, 160))
          .join(", ") || "not available"
      }.`,
      `To stop this part, remove the build label from parent issue #${String(input.parentIssue)}.`,
    ]
      .join("\n\n")
      .slice(0, 5_000),
  };
}
