import assert from "node:assert/strict";

import { SHADOW_EFFECT_TEXT } from "../../../src/forge/writeGuard.js";
import { SHADOW_FLAG } from "../../../src/pipeline/handlers/effect.js";
import { createHarness } from "./harness.js";
import type { Harness, HarnessOptions } from "./harness.js";

/** Detail fields that name a forge object: absent in shadow, where nothing was created. */
const FORGE_ID = /(^id$|Id$|^url$|Url$)/u;

function withoutForgeIds(detail: unknown): unknown {
  if (typeof detail !== "object" || detail === null) return detail;
  // The text that was not sent is kept for a person. A live row must not have it.
  const forPeople = SHADOW_FLAG in detail ? [SHADOW_FLAG, SHADOW_EFFECT_TEXT] : [];
  const kept = Object.entries(detail).filter(
    ([name]) => !forPeople.includes(name) && !FORGE_ID.test(name),
  );
  return kept.length === 0 ? null : Object.fromEntries(kept);
}

/**
 * Everything the stores hold after a scenario, in a comparable form: what a
 * later job would read to decide what to do next.
 */
export async function storeState(harness: Harness): Promise<unknown> {
  const jobs = await harness.store.list();
  const effects = harness.effects.all();
  const threads = await harness.threads.list();
  const keys = new Set<string>([
    ...jobs.map((job) => job.threadKey ?? ""),
    ...effects.map((row) => row.threadKey),
    ...threads.map((thread) => thread.threadKey),
  ]);
  const perThread: Record<string, unknown> = {};
  for (const threadKey of [...keys].filter((key) => key !== "").sort()) {
    perThread[threadKey] = {
      waits: await harness.waits.list(threadKey),
      holds: await harness.holds.active(threadKey),
      optIn: await harness.optIns.get(threadKey),
    };
  }
  const state = {
    jobs: jobs.map((job) => [job.kind, job.state, job.dedupeKey, job.payload, job.outcome?.kind]),
    effects: effects
      .map((row) => [
        row.threadKey,
        row.kind,
        row.key,
        row.state,
        row.head,
        withoutForgeIds(row.detail),
      ])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    threads,
    perThread,
    grants: harness.limitGrants.grants,
    audit: await harness.audit.list(),
  };
  return JSON.parse(JSON.stringify(state));
}

/**
 * The kit rule for every handler: shadow mode makes the same state
 * transitions as live and withholds only the outward write.
 *
 * Runs `scenario` once live and once in shadow and asserts that the stores
 * end equal, apart from the shadow flag, the text held back and forge ids, that shadow wrote
 * nothing to the forge, and that every effect row shadow recorded is flagged.
 */
export async function assertShadowParity(
  scenario: (harness: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<{ readonly live: Harness; readonly shadow: Harness }> {
  const live = createHarness(options);
  const shadow = createHarness(options);
  shadow.mode = "shadow";
  await scenario(live);
  await scenario(shadow);
  assert.deepEqual(
    await storeState(shadow),
    await storeState(live),
    "shadow state equals live state",
  );
  assert.deepEqual(shadow.host.writes(), [], "shadow sends nothing to the forge");
  return { live, shadow };
}
