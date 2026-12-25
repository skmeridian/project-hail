import { z } from "zod";
import { EFFORT_LEVELS } from "./agents.js";
import { duration, positiveInt, secretRef, text } from "./primitives.js";

/** What a budget is scoped to. Mirrors `BudgetScope` in the core contract. */
export const BUDGET_SCOPES = ["run", "thread", "repo", "runner", "global"] as const;

/** What a budget counts. Mirrors `BudgetUnit` in the core contract. */
export const BUDGET_UNITS = ["tokens", "cost_usd", "agent_runs", "rounds", "wall_clock"] as const;

/** The period a budget covers. `rolling` covers the last `hours` hours. */
export const BUDGET_WINDOWS = ["per_run", "per_pr", "per_day", "per_month", "rolling"] as const;

const softRatio = z.number().gt(0).max(1);

/** One limit. Reaching `limit` is exhaustion; reaching the soft ratio issues one warning. */
const limit = z.strictObject({
  scope: z.enum(BUDGET_SCOPES),
  /** A repository slug (scope `repo`) or an agent id (scope `runner`). Omitted: the limit applies to each one separately. */
  id: text.optional(),
  window: z.enum(BUDGET_WINDOWS),
  /** Length of a `rolling` window. */
  hours: positiveInt.optional(),
  unit: z.enum(BUDGET_UNITS),
  /** A positive number, or a duration when the unit is `wall_clock`. */
  limit: z.union([z.number().positive(), duration], {
    error: "must be a positive number, or a duration when the unit is wall_clock",
  }),
  soft_ratio: softRatio.optional(),
});

/** Hail's own budgets. Exceeding one is a stop with a notice, never a silent overrun. */
export const budgets = z
  .strictObject({
    /** Fraction of a limit at which one warning is issued, unless the limit sets its own. */
    soft_ratio: softRatio.default(0.8),
    limits: z.array(limit).default([]),
    /**
     * The cost reserved for a run that has no price estimate (an unpriced
     * model). Without it such a run would hold nothing against a cost limit
     * and several could start past it.
     */
    unpriced_reservation_usd: z.number().positive().default(5),
  })
  .prefault({});

const pauseUntil = z.union([z.literal("reset"), z.literal("manual"), duration], {
  error: 'must be "reset", "manual" or a duration such as "2h"',
});

/**
 * One step of an exhaustion policy.
 *
 * - `failover`: route the role to the next agent that is not paused and has
 *   budget left. The bare word uses the role's own failover list.
 * - `downgrade`: same agent, cheaper settings.
 * - `pause`: open a breaker until the reset time, for a duration, or until a
 *   human resumes. Affected jobs are re-queued without spending an attempt.
 * - `stop`: block the scope with exactly one notice.
 */
const action = z.union(
  [
    z.literal("failover"),
    z.literal("stop"),
    z.strictObject({ failover: z.array(text).min(1) }),
    z.strictObject({
      downgrade: z
        .strictObject({ model: text.optional(), effort: z.enum(EFFORT_LEVELS).optional() })
        .refine((value) => value.model !== undefined || value.effort !== undefined, {
          message: "must set model or effort",
        }),
    }),
    z.strictObject({ pause: z.strictObject({ until: pauseUntil }) }),
  ],
  {
    error:
      "must be failover, stop, { failover: [...] }, { downgrade: {...} } or { pause: { until: ... } }",
  },
);

/**
 * True for an action that always applies. `failover` and `downgrade` may have
 * nowhere to go, so a policy must end with `pause` or `stop`: running out can
 * never fall through to "carry on".
 */
export function isTerminalAction(value: z.output<typeof action>): boolean {
  return value === "stop" || (typeof value === "object" && "pause" in value);
}

const actions = z
  .array(action)
  .min(1)
  .refine((list) => {
    const last = list.at(-1);
    return last !== undefined && isTerminalAction(last);
  }, "must end with a pause or stop action, so that the policy always decides");

/** Outbound notification when something runs out. The URL may carry a token, so it is a secret reference. */
const notify = z
  .strictObject({
    pr_notice: z.boolean().default(true),
    webhook: secretRef.optional(),
  })
  .prefault({});

/**
 * What happens when something runs out: an ordered list of actions per
 * source, first applicable wins. `provider` covers exhaustion a runner
 * reports (usage window or credits gone, signed out, outdated); the other
 * keys cover Hail's own budgets by scope.
 */
export const exhaustion = z
  .strictObject({
    provider: actions.default(["failover", { pause: { until: "reset" } }]),
    run: actions.default(["stop"]),
    thread: actions.default(["stop"]),
    repo: actions.default([{ pause: { until: "reset" } }]),
    runner: actions.default(["failover", { pause: { until: "reset" } }]),
    global: actions.default([{ pause: { until: "reset" } }]),
    /** How often a paused runner is probed when no reset time is known; backs off up to `max_interval`. */
    reprobe: z
      .strictObject({
        interval: duration.default("15m"),
        max_interval: duration.default("6h"),
      })
      .prefault({}),
    /** Capture uncommitted and unpushed work as a patch when a run is interrupted. */
    preserve_work: z.boolean().default(true),
    notify,
  })
  .prefault({});
