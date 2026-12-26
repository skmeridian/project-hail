import path from "node:path";

import { parse as parseYaml } from "yaml";

import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import { parseSecretRef } from "../../config/schema/primitives.js";
import type { AgentConfig, HailConfig } from "../../config/types.js";
import type { AgentAccount } from "../../pipeline/handlers/ports.js";
import { BUNDLED_ADAPTERS } from "../../runners/adapters/index.js";
import { createDirectRunner, directRunnerFromSettings } from "../../runners/direct/index.js";
import { createRunnerRegistry } from "../../runners/registry.js";
import type { CliRunnerConfig } from "../../runners/registry.js";
import { parseAdapterSpec } from "../../runners/spec/schema.js";
import type { ProcessHost, RunnerAuth, RunnerRegistry, Runner } from "../../runners/types.js";
import { parseDuration } from "../../util/duration.js";
import { isHostProgram } from "../../util/programPath.js";
import { agentAccounts } from "./accounts.js";
import type { AccountMember } from "./accounts.js";
import type { VersionProbe } from "./versionProbe.js";

/** A configured agent that cannot be composed. Names the agent and the setting, never a value. */
export class RunnerConfigError extends Error {
  constructor(agentId: string, problem: string) {
    super(`agents.${agentId}: ${problem}`);
    this.name = "RunnerConfigError";
  }
}

/** The time limits of one agent, from its own configuration. */
export interface AgentLimits {
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
}

/** What must be there on the machine before a command-line agent can work. */
export interface AgentProgram {
  /** The program: a name on PATH or a path. */
  readonly command: string;
  /** Names of the variables a subscription sign-in can come from. Empty with an API key. */
  readonly signInEnv: readonly string[];
}

/** The configured agents as runners, and what each one runs with. */
export interface ComposedRunners {
  readonly registry: RunnerRegistry;
  /** @throws for an id that is not configured. */
  authOf(agentId: string): RunnerAuth;
  /** @throws for an id that is not configured. */
  limitsOf(agentId: string): AgentLimits;
  /** The account behind the agent's sign-in, or null for an agent that runs with an API key. */
  accountOf(agentId: string): AgentAccount | null;
  /** What a command-line agent needs on the machine, or null for a `direct` agent. */
  programOf(agentId: string): AgentProgram | null;
  /** The names of the sign-in token variables the agents' adapters declare. Their values belong in redaction. */
  readonly tokenEnv: readonly string[];
}

/** What {@link composeRunners} needs from the host. */
export interface RunnersInput {
  readonly files: ConfigFiles;
  /** Relative adapter paths resolve against this directory. */
  readonly configDir: string;
  /** The platform the agents run on. */
  readonly platform: NodeJS.Platform;
  /** Starts the allow-listed commands of a `direct` agent. */
  readonly processHost: ProcessHost;
  /** Asks a CLI for its version. Absent: no runner can be asked. */
  readonly probe?: VersionProbe;
}

/**
 * The environment variables that hold a code-host credential: those a forge
 * setting names directly, and those behind a declared secret it names.
 */
export function forgeCredentialEnv(config: HailConfig): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(visit);
      return;
    }
    const ref = typeof value === "string" ? parseSecretRef(value) : null;
    if (ref?.source === "env") names.add(ref.name);
    if (ref?.source !== "secret") return;
    const declared: unknown = config.secrets[ref.name];
    // A declaration is a source (`env:NAME`) or a mapping with one; `exec:` may also be handed variables.
    for (const match of JSON.stringify(declared ?? "").matchAll(/"env:([^"]+)"/gu)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
    if (typeof declared === "object" && declared !== null && "pass_env" in declared) {
      for (const name of Array.isArray(declared.pass_env) ? declared.pass_env : []) {
        names.add(String(name));
      }
    }
  };
  visit(config.forges);
  return names;
}

/** @throws {RunnerConfigError} when the agent would be handed a variable that is not for agents. */
function assertNoHostCredential(
  id: string,
  agent: AgentConfig,
  forbidden: ReadonlySet<string>,
  tokenEnv?: string,
) {
  const folded = new Set([...forbidden].map((name) => name.toUpperCase()));
  const named = [
    ...agent.env_passthrough,
    ...(agent.auth.api_key_env ?? []),
    ...(agent.auth.config_home_env === undefined ? [] : [agent.auth.config_home_env]),
    ...(tokenEnv === undefined ? [] : [tokenEnv]),
  ];
  for (const name of named) {
    // Windows reads names without regard to case, so they are compared that way everywhere.
    if (folded.has(name.toUpperCase()) || name.toUpperCase().startsWith("HAIL_")) {
      throw new RunnerConfigError(
        id,
        `may not be given ${name}: it belongs to the host or to a code host`,
      );
    }
  }
}

/** The adapter spec an agent names: a bundled one, or a YAML or JSON file. */
async function specOf(id: string, adapter: string, input: RunnersInput): Promise<object> {
  const bundled = Object.hasOwn(BUNDLED_ADAPTERS, adapter) ? BUNDLED_ADAPTERS[adapter] : undefined;
  if (bundled !== undefined) return bundled;
  let spec: unknown;
  try {
    spec = parseYaml(await input.files.readText(path.resolve(input.configDir, adapter)));
  } catch (error) {
    throw new RunnerConfigError(
      id,
      `adapter is not a bundled one (${Object.keys(BUNDLED_ADAPTERS).join(", ")}) and could not ` +
        `be read as a file (${error instanceof Error ? error.name : "unknown error"})`,
    );
  }
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new RunnerConfigError(id, "the adapter file does not hold an adapter specification");
  }
  return spec;
}

/**
 * Builds every configured agent as a runner. Called once, at start-up.
 *
 * Invariants:
 * - An agent is refused, not weakened, when a setting cannot be honoured:
 *   extra arguments (they could undo the profile the runner's enforcement is
 *   declared for), an output limit a command-line agent has no way to take,
 *   and an auth mode the adapter does not offer.
 * - No agent's program is looked up in its working directory, which is a
 *   checkout.
 * - No agent is given a variable that holds a code-host credential, nor any
 *   `HAIL_` variable.
 *
 * @throws {RunnerConfigError | TypeError} naming the agent, never a value.
 */
export async function composeRunners(
  config: HailConfig,
  input: RunnersInput,
): Promise<ComposedRunners> {
  const forbidden = forgeCredentialEnv(config);
  const cli: CliRunnerConfig[] = [];
  const direct: Runner[] = [];
  const auths = new Map<string, RunnerAuth>();
  const limits = new Map<string, AgentLimits>();
  const members: AccountMember[] = [];
  const programs = new Map<string, AgentProgram>();
  const tokenEnv = new Set<string>();
  for (const [id, agent] of Object.entries(config.agents)) {
    assertNoHostCredential(id, agent, forbidden);
    limits.set(id, {
      timeoutMs: parseDuration(agent.timeout),
      idleTimeoutMs: parseDuration(agent.idle_timeout),
    });
    const passthroughEnv = agent.env_passthrough;
    if (agent.type === "direct") {
      const { options, auth } = directRunnerFromSettings(id, agent, {
        processHost: input.processHost,
      });
      direct.push(createDirectRunner(options));
      auths.set(id, { ...auth, passthroughEnv });
      continue;
    }
    if (agent.extra_args.length > 0) {
      throw new RunnerConfigError(id, "extra_args is not supported yet; use an adapter file");
    }
    if (agent.max_output_tokens !== undefined) {
      throw new RunnerConfigError(id, "max_output_tokens applies to direct agents only");
    }
    const spec = await specOf(id, agent.adapter, input);
    cli.push({
      id,
      spec: agent.local ? { ...spec, local: true } : spec,
      ...(input.probe === undefined ? {} : { probe: input.probe }),
      ...(agent.command === undefined ? {} : { command: agent.command }),
      defaults: {
        ...(agent.model === undefined ? {} : { model: agent.model }),
        ...(agent.effort === undefined ? {} : { effort: agent.effort }),
      },
    });
    const { auth: offered, command: ownCommand } = parseAdapterSpec(spec);
    // The configuration has looked at its own `command`; an adapter file is read only here.
    const command = agent.command ?? ownCommand;
    if (!isHostProgram(command, input.platform)) {
      throw new RunnerConfigError(id, "command must be a program name on PATH or a full path");
    }
    const { mode, api_key_env: apiKeyEnv, config_home_env: configHomeEnv } = agent.auth;
    if (mode === "subscription") {
      members.push({
        agentId: id,
        ...(agent.account === undefined ? {} : { named: agent.account }),
        signIn: configHomeEnv ?? offered.config_home_env ?? agent.adapter,
        renews: offered.subscription?.renews_sign_in === true,
      });
    }
    const token = offered[mode]?.token_env;
    const home = configHomeEnv ?? offered.config_home_env;
    programs.set(id, {
      command,
      signInEnv: mode === "subscription" ? [token, home].filter((name) => name !== undefined) : [],
    });
    if (token !== undefined) {
      assertNoHostCredential(id, agent, forbidden, token);
      tokenEnv.add(token);
    }
    auths.set(id, {
      mode,
      passthroughEnv,
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      ...(configHomeEnv === undefined ? {} : { configHomeEnv }),
    });
  }
  const registry = createRunnerRegistry(cli, direct);
  const known = <T>(from: ReadonlyMap<string, T>, id: string): T => {
    const found = from.get(id);
    if (found === undefined) throw new RunnerConfigError(id, "is not configured");
    return found;
  };
  for (const id of registry.ids()) {
    const { mode } = known(auths, id);
    if (registry.get(id)?.authModes.includes(mode) !== true) {
      throw new RunnerConfigError(id, `its adapter does not offer auth mode ${mode}`);
    }
  }
  const accounts = agentAccounts(config.accounts, members, parseDuration(config.jobs.lease));
  return {
    registry,
    accountOf: (id) => accounts.get(id) ?? null,
    programOf: (id) => programs.get(id) ?? null,
    authOf: (id) => known(auths, id),
    limitsOf: (id) => known(limits, id),
    tokenEnv: [...tokenEnv],
  };
}

/**
 * The VALUES of the API keys and sign-in tokens (`tokenEnv`) the configured
 * agents may read, so they can be registered for redaction. Secret: for that
 * use only. Never log, store or pass them on.
 */
export function agentKeyValues(
  config: HailConfig,
  env: ConfigEnv,
  tokenEnv: readonly string[],
): string[] {
  return [
    ...Object.values(config.agents).flatMap((agent) => agent.auth.api_key_env ?? []),
    ...tokenEnv,
  ]
    .map((name) => env[name] ?? "")
    .filter((value) => value !== "");
}
