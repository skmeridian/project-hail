import assert from "node:assert/strict";

import type { Job } from "../../../src/core/types.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../../src/pipeline/handlers/deps.js";
import { INFORMATIONAL_NOTICES } from "../../../src/pipeline/notices.js";

/** Notices the core queues for a job that failed or a wait that ran out: no handler wrote them. */
const WITHOUT_WORDS: readonly unknown[] = ["job-failed", "wait-expired", ...INFORMATIONAL_NOTICES];

/**
 * Asserts that a notice job carries what its stop wrote: what stopped and
 * what a person can do, and at a limit no plain retry. The harness and
 * `notices()` ask this of every stop any handler test runs into, so a stop
 * that loses its words fails the test that covers it.
 */
export function assertTold(payload: Job["payload"]): void {
  const { notice, reason, what, actions } = payload;
  if (WITHOUT_WORDS.includes(notice)) return;
  const stop = `the notice job ${JSON.stringify([notice, reason])}`;
  assert.ok(typeof what === "string" && what !== "", `${stop} does not say what stopped`);
  assert.ok(Array.isArray(actions) && actions.length > 0, `${stop} lost what a person can do`);
  if (notice !== "limit-reached" && notice !== "limit-parked") return;
  assert.ok(
    !JSON.stringify(actions).includes(DEFAULT_COMMAND_TAG_SET.retry),
    `${stop} recommends a plain retry at a limit`,
  );
}
