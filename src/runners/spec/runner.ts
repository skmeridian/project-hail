/**
 * Builds an `AgentRunner` from a declarative adapter spec. The runner is
 * pure: it plans and parses, and never spawns, reads a credential or touches
 * the network. The process host owns everything with a side effect.
 */
import type {
  AgentRunner,
  AuthMode,
  CapabilityProfile,
  Enforcement,
  ReadsOutside,
  ProbeResult,
  SignInHelp,
} from "../types.js";
import type { TriedOn } from "../readsOutside.js";
import { classifyExit } from "./classify.js";
import { createParser } from "./parser.js";
import { planLaunch } from "./plan.js";
import { parseAdapterSpec } from "./schema.js";
import type { AdapterSpec } from "./schema.js";

/** Per-installation settings layered over a spec. */
export interface CliRunnerOptions {
  /** The runner id from configuration. Several runners may share one spec. */
  readonly id: string;
  /** Overrides the spec's executable (a full path, or a wrapper). */
  readonly command?: string;
  readonly defaults?: { readonly model?: string; readonly effort?: string };
  /**
   * What this host really enforces, when it differs from the spec (a sandbox
   * that cannot start on this operating system, say). Assignment compares
   * this against a role's minimum, so it must state the truth.
   */
  readonly enforcement?: Readonly<Partial<Record<CapabilityProfile, Enforcement>>>;
  /**
   * Turns a spec option on or off for this runner, by name. Unmentioned
   * options keep the spec's default.
   */
  readonly options?: Readonly<Record<string, boolean>>;
  /**
   * `agent_git_hooks`: whether `git` commands the agent starts may run the
   * repository's hooks. `off` (the default) points git at an empty hooks
   * directory. `repo` lets them run and is accepted only when every profile
   * of this runner is `sandboxed` on this host, because a hook is a program
   * the pull request can write.
   */
  readonly agentGitHooks?: "off" | "repo";
  /** Runs the version probe. Injected by composition code; the adapter itself never spawns. */
  readonly probe?: (command: string, args: readonly string[]) => Promise<ProbeResult>;
}

/**
 * Creates a CLI runner from a spec (validated here if it is not already).
 *
 * @throws {TypeError} when the spec is invalid, an enforcement override
 * names a profile the spec does not offer, or an option is set that the
 * spec does not declare.
 */
export function createCliRunner(specInput: unknown, options: CliRunnerOptions): AgentRunner {
  const spec: AdapterSpec = parseAdapterSpec(specInput, `adapter spec for "${options.id}"`);
  const command = options.command ?? spec.command;

  const profiles: Partial<Record<CapabilityProfile, Enforcement>> = {};
  const readsOutside: Partial<Record<CapabilityProfile, ReadsOutside>> = {};
  const refusalTriedOn: Partial<Record<CapabilityProfile, TriedOn>> = {};
  // The spec speaks of its default options. With another choice nobody has looked.
  const asTried = Object.entries(options.options ?? {}).every(
    ([name, on]) => spec.options[name]?.default === on,
  );
  for (const name of ["read-only", "workspace-write"] as const) {
    const profile = spec.profiles[name];
    const override = options.enforcement?.[name];
    if (profile !== undefined) {
      profiles[name] = override ?? profile.enforcement;
      const said = profile.reads_outside;
      readsOutside[name] = said === "no" && !asTried ? "unknown" : said;
      if (profile.refusal_tried_on !== undefined) refusalTriedOn[name] = profile.refusal_tried_on;
    } else if (override !== undefined) {
      throw new TypeError(`Runner "${options.id}" has no "${name}" profile to override.`);
    }
  }
  for (const name of Object.keys(options.options ?? {})) {
    if (!Object.hasOwn(spec.options, name)) {
      throw new TypeError(
        `Runner "${options.id}" sets an option "${name}" its adapter does not declare.`,
      );
    }
  }
  const agentGitHooks: unknown = options.agentGitHooks ?? "off";
  if (agentGitHooks !== "off" && agentGitHooks !== "repo") {
    throw new TypeError(`Runner "${options.id}": agent_git_hooks must be "off" or "repo".`);
  }
  if (agentGitHooks === "repo" && Object.values(profiles).some((level) => level !== "sandboxed")) {
    throw new TypeError(
      `Runner "${options.id}" sets agent_git_hooks to "repo", which needs every profile to be sandboxed: a repository hook is a program the pull request can write.`,
    );
  }
  const authModes = (["subscription", "api-key"] as const).filter(
    (mode): mode is AuthMode => spec.auth[mode] !== undefined,
  );
  const needsTrustedRepo = authModes.filter(
    (mode) => spec.auth[mode]?.requires_trusted_repo_config === true,
  );
  const signIn: Partial<Record<AuthMode, SignInHelp>> = {};
  for (const mode of authModes) {
    const help = spec.auth[mode]?.sign_in;
    if (help === undefined) continue;
    const { command: signInCommand, token_command: tokenCommand } = help;
    signIn[mode] = {
      command: signInCommand,
      ...(tokenCommand === undefined ? {} : { tokenCommand }),
    };
  }
  const probe = options.probe;
  const versionArgs = spec.version_args;

  return {
    family: "cli",
    id: options.id,
    profiles,
    readsOutside,
    refusalTriedOn,
    authModes,
    defaults: { ...options.defaults },
    local: spec.local,
    agentGitHooks,
    ...(needsTrustedRepo.length === 0 ? {} : { requiresTrustedRepoConfig: needsTrustedRepo }),
    ...(Object.keys(signIn).length === 0 ? {} : { signIn }),
    plan: (request) =>
      planLaunch(
        spec,
        command,
        {
          ...request,
          ...pick("model", request.model ?? options.defaults?.model),
          ...pick("effort", request.effort ?? options.defaults?.effort),
        },
        options.options,
      ),
    parser: () => createParser(spec),
    classify: (exit) => classifyExit(spec, exit),
    ...(probe !== undefined && versionArgs !== undefined
      ? { probe: () => probe(command, versionArgs) }
      : {}),
  };
}

function pick<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}
