import { z } from "zod";
import { DEFAULT_IDLE_TIMEOUT } from "../../util/idleTimeout.js";
import {
  argv,
  count,
  duration,
  envName,
  hostProgram,
  httpUrl,
  positiveInt,
  text,
} from "./primitives.js";

/** How strongly a runner enforces a capability profile. Mirrors `Enforcement` in the runner contract. */
export const ENFORCEMENT_LEVELS = ["sandboxed", "tool-policy", "prompt-only"] as const;

/** The shared effort ladder; adapters map it to their own settings. */
export const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const;

/**
 * How a runner pays for model calls. `subscription` is a vendor CLI's own
 * signed-in session; `api-key` passes the named variables through. With
 * `api-key` and no variable named the runner gets no credential at all, which
 * is the normal case for a local endpoint. Only names appear here.
 */
const agentAuth = z.strictObject({
  mode: z.enum(["subscription", "api-key"]),
  api_key_env: z.array(envName).optional(),
  /** The variable that points a CLI at its configuration home, when it has one. */
  config_home_env: envName.optional(),
});

const common = {
  /** The vendor or model family behind the agent, in the operator's own words. Only compared, by `hail config check`. */
  family: text.optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  /** The last bound on one run, whatever it is doing: it ends a run that prints for ever. */
  timeout: duration.default("2h"),
  /**
   * The normal end of a stuck run: this long without output and without
   * a process under the agent working. After the final answer a shorter limit of
   * the host applies.
   */
  idle_timeout: duration.default(DEFAULT_IDLE_TIMEOUT),
  /** Other variables the runner may inherit (a proxy, a certificate bundle). Never a code-host credential. */
  env_passthrough: z.array(envName).default([]),
  /** True for a local endpoint: no usage breaker applies and "not loaded" is a transient condition. */
  local: z.boolean().default(false),
  max_output_tokens: positiveInt.optional(),
};

/** A command-line agent driven through a declarative adapter. */
const cliAgent = z.strictObject({
  type: z.literal("cli"),
  /** The adapter: the id of a bundled adapter specification, or a path to one. */
  adapter: text,
  /** The executable, when it is not the adapter's default: a name on `PATH`, or a full path. */
  command: hostProgram.optional(),
  /** Extra arguments appended to the adapter's own. */
  extra_args: z.array(z.string()).default([]),
  /** A model id. Always configuration: no model name is built into Hail. */
  model: text.optional(),
  /** Stated explicitly for every CLI agent, because it decides who is billed. */
  auth: agentAuth,
  /**
   * The entry of `accounts` that this agent's sign-in belongs to. Agents that
   * use one vendor account name the same entry, on every host. Omitted: the
   * agents of one host that use the same sign-in directory count together.
   */
  account: text.optional(),
  ...common,
});

/** One vendor account that agents share through their sign-in (`auth.mode: subscription`). */
export const account = z.strictObject({
  /**
   * Agent runs at the same time, over all hosts. Omitted: 1 when the CLI of
   * one of its agents renews its sign-in file, otherwise no limit.
   */
  max_runs: positiveInt.optional(),
  /**
   * When every place is taken. `wait`: the job waits for one. `failover`: the
   * role's next agent takes the run, and the job waits only when none can.
   */
  when_busy: z.enum(["wait", "failover"]).default("wait"),
});

/** Tools the host executes for a `tool-loop` run. The model never gets a shell of its own. */
const tools = z
  .strictObject({
    /** Commands the model may ask the host to run, each as an argument-array prefix. */
    commands: z.array(argv).default([]),
    max_turns: positiveInt.default(20),
  })
  .prefault({});

/**
 * A runner that calls a model API in-process, with no CLI. This is what makes
 * open and self-hosted models first-class: any endpoint that speaks one of
 * the two protocols works.
 */
const directAgent = z.strictObject({
  type: z.literal("direct"),
  api: z.enum(["openai-compatible", "anthropic-messages"]),
  /** The endpoint. Required for `openai-compatible`; optional otherwise. */
  base_url: httpUrl.optional(),
  model: text,
  /** `single-shot`: the host supplies all context. `tool-loop`: a bounded, host-executed tool set. */
  mode: z.enum(["single-shot", "tool-loop"]).default("single-shot"),
  auth: agentAuth.default({ mode: "api-key" }),
  tools,
  /** Use the provider's structured-output feature when it has one. The delimited result block is always required. */
  structured_output: z.boolean().default(false),
  /** Bounded repair turns when the result block is missing or invalid. */
  repair_turns: count.max(2).default(1),
  ...common,
});

/** One configured agent (runner). */
export const agent = z.discriminatedUnion("type", [cliAgent, directAgent]);

/** One backup: an agent id, or an agent with its own model and effort. */
const failoverEntry = z.union([
  text,
  z.strictObject({
    agent: text,
    model: text.optional(),
    effort: z.enum(EFFORT_LEVELS).optional(),
  }),
]);

/**
 * The first rule whose labels include one label on the pull request replaces
 * the fields it sets. A rule that names agents and no model does not keep the
 * role's model, and it has no pin. It keeps the role's effort, and the role's
 * failover when it names none. A rule that names no agents keeps the role's
 * model, pin and failover unless it sets its own.
 */
const whenRule = z.strictObject({
  labels: z.array(text).min(1),
  agents: z.array(text).min(1).optional(),
  model: text.optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  failover: z.array(failoverEntry).optional(),
});

/** Which agents hold a seat, and how they take turns. Shared by the roles and by a reviewer that is an agent. */
export const staffing = {
  /** Agent ids in order of preference; rotation walks this list. */
  agents: z.array(text).min(1),
  /** Move to the next agent every N rounds. 0: no rotation. Independence between roles wins over it. */
  rotate_every_rounds: count.default(0),
  /** Always use this agent (rotation off). */
  pinned: text.optional(),
  /** Agents to try, in order, when the chosen one is paused or out of budget. An id, or `{ agent, model, effort }`. */
  failover: z.array(failoverEntry).default([]),
  /** The weakest enforcement the role accepts. */
  min_enforcement: z.enum(ENFORCEMENT_LEVELS).optional(),
  /** Per-role overrides of the agent's own settings. */
  model: text.optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
};

/** One failover entry as the loader returns it. */
export type FailoverEntry = z.output<typeof failoverEntry>;
/** One `when` rule as the loader returns it. */
export type WhenRule = z.output<typeof whenRule>;

/** How one role is staffed. */
const role = z.strictObject({
  ...staffing,
  /**
   * Whether an exhaustion policy may downgrade this role's model or effort.
   * Omitted: no for `review` (a weaker review is not the review that was
   * asked for; the role pauses instead), yes for the others.
   */
  allow_downgrade: z.boolean().optional(),
  /** Ordered. The first rule with a matching label wins. */
  when: z.array(whenRule).default([]),
});

/** The roles an agent runs under. `external`: every agent reviewer of the repository. */
export const AGENT_ROLES = ["review", "fix", "resolve", "plan", "external"] as const;

/**
 * Who does what. The capability profile of each role is fixed, not
 * configurable: `review` and `plan` are always read-only, `fix`, `resolve`
 * and `build` always write only inside the workspace. No role can push or
 * reach the code host. Nothing runs `plan` or `build` yet. Omitted, `plan`
 * uses the `review` assignment and `build` uses the `fix` assignment.
 */
export const roles = z
  .strictObject({
    review: role.optional(),
    fix: role.optional(),
    /** Resolves real content conflicts. Omitted: the `fix` assignment is used. */
    resolve: role.optional(),
    /** Reads only. Omitted: the `review` assignment is used. Nothing runs it yet. */
    plan: role.optional(),
    /** Writes only inside its workspace. Omitted: the `fix` assignment is used. Nothing runs it yet. */
    build: role.optional(),
  })
  .prefault({});
