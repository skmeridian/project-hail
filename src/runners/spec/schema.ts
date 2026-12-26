/**
 * The declarative adapter spec: everything Hail needs to know about an agent
 * CLI, as data. A spec says how to build the command line for a profile and
 * an auth mode, how to read the output stream, and how to tell failure
 * classes apart. It contains no code, so adding a CLI is a configuration
 * change; `createCliRunner` turns a validated spec into an `AgentRunner`.
 *
 * Keys are snake_case because the same shape is written in YAML configuration.
 * Unknown keys are rejected so a typo is an error, never a silently ignored flag.
 */
import { z } from "zod";

import { isConfinedRelativePath, PLACEHOLDER_NAMES, placeholdersIn } from "./template.js";

const name = z.string().min(1);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, "not an environment variable name");
const scratchPath = z
  .string()
  .refine(isConfinedRelativePath, "must be a relative path inside the scratch directory");
const pattern = z.string().min(1).refine(compiles, "not a valid regular expression");
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const conditions = z.record(z.string(), z.union([scalar, z.array(scalar)]));
const enforcement = z.enum(["sandboxed", "tool-policy", "prompt-only"]);

function compiles(source: string): boolean {
  try {
    new RegExp(source, "imu");
    return true;
  } catch {
    return false;
  }
}

const profileSchema = z.strictObject({
  /** How strongly this CLI enforces the profile with these arguments. Declare what is true, not what is hoped. */
  enforcement,
  /**
   * Whether the CLI, started with these arguments and the spec's default
   * options, can read files outside the checkout. `no` only when it was seen
   * to refuse, and then `refusal_tried_on` says where: on another platform or
   * with an older version it counts as `unknown`.
   */
  reads_outside: z.enum(["no", "yes", "unknown"]).default("unknown"),
  refusal_tried_on: z
    .strictObject({
      /** As Node names them: `linux`, `darwin`, `win32`. */
      platforms: z.array(z.string().min(1)).min(1),
      from_version: z.string().regex(/^\d{1,9}(\.\d{1,9})+$/u, "not a version such as 1.2.3"),
    })
    .optional(),
  /** Arguments spliced in where the argument list says `{profile}`. */
  args: z.array(z.string()).default([]),
  /** Fixed child environment values for this profile. Never credentials. `{scratch}` and `{scratch:<path>}` expand. */
  env: z.record(envName, z.string()).default({}),
});

/** One plain command line, fit to be shown to a person: no quoting, no shell syntax. */
const shownCommand = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._=-]{0,99}$/u, "not a plain command");

const authModeSchema = z.strictObject({
  /** Arguments spliced in where the argument list says `{auth}`. */
  args: z.array(z.string()).default([]),
  /** Extra variable names the child inherits in this mode. */
  inherit: z.array(envName).default([]),
  /**
   * The one variable that holds this CLI's own sign-in token in this mode.
   * Only a name given here reaches the child although it looks like a
   * credential, and only the child of this adapter. A code-host credential
   * and a host secret stay refused whatever is named.
   */
  token_env: envName.optional(),
  /** Fixed child environment values in this mode. `{scratch}` and `{scratch:<path>}` expand. */
  set: z.record(envName, z.string()).default({}),
  /**
   * True when the CLI renews its sign-in in a file and a second run at the
   * same moment can spoil it. Runs that share the sign-in then go one at a
   * time, unless the operator says otherwise (`accounts.<name>.max_runs`).
   */
  renews_sign_in: z.boolean().default(false),
  /** Point `config_home_env` at a throwaway directory under the scratch directory. */
  isolate_config_home: z.boolean().default(false),
  /**
   * True when, in this mode, the CLI reads configuration or environment
   * files from the repository checkout and nothing here can stop it. A pull
   * request controls those files, so assignment refuses the runner for a
   * pull request whose content is not trusted.
   */
  requires_trusted_repo_config: z.boolean().default(false),
  /**
   * How a person signs this CLI in again. Shown in the notice of a paused
   * agent; never run by Hail. `token_command` makes a new token, for a CLI
   * that can take its sign-in from a variable.
   */
  sign_in: z
    .strictObject({ command: shownCommand, token_command: shownCommand.optional() })
    .optional(),
});

/** Event kinds a rule can emit. `error` records text for failure classification; `ignore` drops the event. */
export const EMIT_KINDS = [
  "init",
  "text",
  "thinking",
  "tool",
  "tool-result",
  "usage",
  "final",
  "error",
  "ignore",
] as const;

const eventRuleSchema = z.strictObject({
  /** Conditions on the event. All must hold. */
  when: conditions.default({}),
  /** Path to an array inside the event; the rule then runs once per element. */
  each: z.string().min(1).optional(),
  /** Conditions on each element, when `each` is set. */
  item: conditions.default({}),
  emit: z.enum(EMIT_KINDS),
  /** Field name to path. Paths are relative to the element when `each` is set, else to the event. */
  fields: z.record(z.string(), z.string()).default({}),
});

const finalSource = z.enum(["event", "file", "text-all", "text-last", "stdout"]);

const outputSchema = z.strictObject({
  /** `jsonl`: one JSON event per stdout line. `text`: plain text; every stdout line is a text event. */
  format: z.enum(["jsonl", "text"]),
  /** Rules for `jsonl`. Every matching rule emits; a line no rule matches becomes a `raw` event. */
  events: z.array(eventRuleSchema).default([]),
  final: z.strictObject({
    /** Where the final answer is read from, in order; the first non-empty source wins. */
    from: z.array(finalSource).min(1),
    /** The file for the `file` source, relative to the scratch directory. */
    file: scratchPath.optional(),
  }),
  /** For `text` output: a line that means "the agent has given its final answer". */
  final_signal: z.strictObject({ stream: z.enum(["stdout", "stderr"]), pattern }).optional(),
});

const optionSchema = z.strictObject({
  /** Whether the option is on when the runner's configuration does not say. */
  default: z.boolean(),
  /** Arguments spliced in where the argument list says `{option:<name>}`, when the option is on. */
  args: z.array(z.string()).min(1),
});

const failureClass = z.enum(["usage-exhausted", "capacity", "auth", "outdated", "failed"]);

const failureRuleSchema = z
  .strictObject({
    class: failureClass.optional(),
    /** Case-insensitive, multi-line regular expression. */
    pattern,
    /**
     * Where to look. `errors` is the text of error events and failed final
     * events, not the whole stream. Default: `stderr`, plus `errors` for
     * `jsonl`. `stdout` is the model's prose and is scanned only when named.
     */
    streams: z
      .array(z.enum(["stderr", "stdout", "errors"]))
      .min(1)
      .optional(),
    /** Maps capture group 1 (an HTTP status, say) to a class. A capture with no entry does not match. */
    by_capture: z.record(z.string(), failureClass).optional(),
    /** The rule does not apply when this also matches the same text. */
    unless: pattern.optional(),
    /**
     * Only for a process that exited by itself (not timed out, not killed for
     * silence). Set it on every rule that can open a breaker. The classifier
     * also refuses a breaker class for a killed run on its own.
     */
    self_exited_only: z.boolean().default(false),
    exit_codes: z.array(z.number().int()).optional(),
    /** What a person reads instead of the matched text, when that text does not say what to do. */
    detail: z.string().min(1).max(400).optional(),
    /** Reads the provider's reset time: capture group 1 of `pattern`, in the stated form. */
    reset: z.strictObject({ pattern, as: z.enum(["iso", "epoch-seconds", "epoch-ms"]) }).optional(),
  })
  .refine((rule) => rule.class !== undefined || rule.by_capture !== undefined, {
    message: "a failure rule needs `class` or `by_capture`",
  });

/** Validates an adapter spec. Parsing fills defaults; the result is what the interpreter reads. */
export const adapterSpecSchema = z
  .strictObject({
    /** The executable: a name on PATH or a path. Never a shell command line. */
    command: name,
    /** Arguments for a version probe that starts no session, such as `["--version"]`. */
    version_args: z.array(z.string()).optional(),
    /** True for a CLI that only talks to a local endpoint: no usage breaker applies. */
    local: z.boolean().default(false),
    /** Maps Hail's effort ladder (`low`, `medium`, `high`, `max`) to this CLI's values. Unlisted values pass through. */
    effort_map: z.record(z.string(), z.string()).default({}),
    prompt: z.strictObject({
      /** How the prompt reaches the CLI. Prefer `stdin` or `file`: `arg` is bounded by the OS argument limit. */
      via: z.enum(["stdin", "file", "arg"]),
      /** The prompt file for `via: file`, relative to the scratch directory. */
      file: scratchPath.default("prompt.md"),
    }),
    /** Files written under the scratch directory before the spawn, referenced as `{file:<name>}`. */
    files: z.record(name, z.strictObject({ path: scratchPath, content: z.string() })).default({}),
    /**
     * The argument list, as groups. A group is dropped whole when it uses a
     * placeholder with no value (no model configured, say). The groups
     * `["{profile}"]` and `["{auth}"]` splice in the profile's and the auth mode's arguments.
     */
    args: z.array(z.array(z.string()).min(1)),
    /**
     * Named switches an installation can turn on or off per runner, each a
     * group of arguments spliced in at `["{option:<name>}"]`. For a flag
     * that only some versions of the CLI accept, or that an operator may
     * need to drop: the default is stated here and the choice is visible in
     * configuration, instead of a copy of the whole spec.
     */
    options: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/u), optionSchema).default({}),
    profiles: z.strictObject({
      "read-only": profileSchema.optional(),
      "workspace-write": profileSchema.optional(),
    }),
    auth: z.strictObject({
      /** Every variable this CLI would accept an API credential from. Stripped in `subscription` mode. */
      api_key_env: z.array(envName).default([]),
      /** The variable that points the CLI at its configuration home, when it has one. */
      config_home_env: envName.optional(),
      subscription: authModeSchema.optional(),
      "api-key": authModeSchema.optional(),
    }),
    output: outputSchema,
    /** Evaluated in order for a run that was not ok; the first rule that matches decides. */
    failures: z.array(failureRuleSchema).default([]),
  })
  .superRefine((spec, ctx) => {
    const fail = (message: string): void => {
      ctx.addIssue({ code: "custom", message });
    };
    if (Object.values(spec.profiles).every((profile) => profile === undefined)) {
      fail("an adapter must offer at least one profile");
    }
    if (spec.auth.subscription === undefined && spec.auth["api-key"] === undefined) {
      fail("an adapter must offer at least one auth mode");
    }
    for (const profile of Object.values(spec.profiles)) {
      const refuses = profile?.reads_outside === "no";
      if (refuses !== (profile?.refusal_tried_on !== undefined)) {
        fail("`reads_outside: no` needs `refusal_tried_on`, and nothing else may have it");
      }
      if (refuses && spec.version_args === undefined) {
        fail("`reads_outside: no` needs `version_args`: it holds from a version on");
      }
    }
    for (const mode of [spec.auth.subscription, spec.auth["api-key"]]) {
      if (mode?.isolate_config_home === true && spec.auth.config_home_env === undefined) {
        fail("`isolate_config_home` needs `auth.config_home_env`");
      }
    }
    if (spec.output.final.from.includes("file") && spec.output.final.file === undefined) {
      fail("`output.final.from: file` needs `output.final.file`");
    }
    const nested = [
      ...Object.values(spec.options).flatMap((option) => option.args),
      ...Object.values(spec.profiles).flatMap((profile) => profile?.args ?? []),
      ...(spec.auth.subscription?.args ?? []),
      ...(spec.auth["api-key"]?.args ?? []),
    ];
    for (const template of [...spec.args.flat(), ...nested]) {
      for (const use of placeholdersIn(template)) {
        const known = (PLACEHOLDER_NAMES as readonly string[]).includes(use.name);
        if (!known) fail(`unknown placeholder {${use.name}} in "${template}"`);
        if (use.name === "prompt" && spec.prompt.via !== "arg") {
          fail("{prompt} is only available with `prompt.via: arg`");
        }
        if (use.name === "prompt_file" && spec.prompt.via !== "file") {
          fail("{prompt_file} is only available with `prompt.via: file`");
        }
        if (use.name === "file" && !Object.hasOwn(spec.files, use.argument ?? "")) {
          fail(`{file:${use.argument ?? ""}} names a file that is not declared under \`files\``);
        }
        if (use.name === "scratch" && use.argument !== undefined) {
          if (!isConfinedRelativePath(use.argument)) fail(`{scratch:…} must stay inside scratch`);
        }
        if ((use.name === "profile" || use.name === "auth") && template !== `{${use.name}}`) {
          fail(`{${use.name}} must be a whole argument`);
        }
        if (use.name === "option") {
          const optionName = use.argument ?? "";
          if (template !== `{option:${optionName}}`) fail("{option:…} must be a whole argument");
          if (!Object.hasOwn(spec.options, optionName)) {
            fail(`{option:${optionName}} names an option that is not declared under \`options\``);
          }
        }
      }
    }
    for (const template of nested) {
      if (/\{(?:profile|auth)\}/u.test(template)) fail("{profile} and {auth} cannot nest");
      if (/\{option:/u.test(template)) fail("{option:…} cannot nest");
    }
    for (const group of spec.args) {
      if (group.length > 1 && group.some((template) => /\{option:/u.test(template))) {
        fail("{option:…} must be a group of its own");
      }
    }
    const fixed = [
      ...Object.values(spec.profiles).flatMap((profile) => Object.values(profile?.env ?? {})),
      ...Object.values(spec.auth.subscription?.set ?? {}),
      ...Object.values(spec.auth["api-key"]?.set ?? {}),
    ];
    for (const value of fixed) {
      for (const use of placeholdersIn(value)) {
        if (use.name !== "scratch" || use.argument === undefined) continue;
        if (!isConfinedRelativePath(use.argument)) fail(`{scratch:…} must stay inside scratch`);
      }
    }
  });

/** A validated adapter spec with defaults filled in. */
export type AdapterSpec = z.infer<typeof adapterSpecSchema>;
/** An adapter spec as written, before defaults. Bundled specs and configuration use this shape. */
export type AdapterSpecInput = z.input<typeof adapterSpecSchema>;
/** One event rule of a validated spec. */
export type EventRule = AdapterSpec["output"]["events"][number];
/** One failure rule of a validated spec. */
export type FailureRule = AdapterSpec["failures"][number];

/**
 * Validates a spec and fills defaults.
 *
 * @throws {TypeError} naming every problem, so a bad spec stops start-up instead of failing mid-run.
 */
export function parseAdapterSpec(input: unknown, label = "adapter spec"): AdapterSpec {
  const result = adapterSpecSchema.safeParse(input);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return `${where}${issue.message}`;
  });
  throw new TypeError(`Invalid ${label}: ${problems.join("; ")}`);
}
