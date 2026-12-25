import { createHash } from "node:crypto";

/**
 * The edit version of a review: what makes two reports of a review "the same
 * version" for ingest deduplication (`payload.editVersion`).
 *
 * A review's submission time alone is not a version. Dismissing a review
 * changes its state and leaves that time as it was, so a version made of the
 * time only would call the dismissal a duplicate of the submission and drop
 * it, and the dismissed approval would keep counting. Editing the text of a
 * review leaves both the state and the time as they were. The version is
 * therefore the state, the time and a digest of the text.
 *
 * Invariants:
 * - Webhook adapters and polling ingest both build the version with this one
 *   function from the same three forge fields, so one review version has one
 *   spelling whichever way it arrives. Build it nowhere else.
 * - Only fields that every read path of the forge states may go in. An
 *   update time that a webhook carries and the list API does not would give
 *   the two paths different versions and enqueue every review twice.
 * - The time is written in one spelling per instant; a value that is not a
 *   time is kept as it is. No usable time means no version (undefined), and
 *   ingest then makes no version check.
 * - The text enters as a digest, with line endings made equal, never as text.
 *
 * Pure.
 */
export function reviewEditVersion(
  state: string,
  time: string | undefined,
  body: string,
): string | undefined {
  const trimmed = time?.trim() ?? "";
  if (trimmed === "") return undefined;
  const ms = /^\d{4}-\d{2}-\d{2}[Tt ]/u.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  const instant = Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
  const text = createHash("sha256").update(body.replace(/\r\n/gu, "\n").trim()).digest("hex");
  return `${state.trim().toLowerCase()}:${instant}:${text.slice(0, 16)}`;
}
