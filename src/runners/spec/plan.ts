/**
 * Turns a validated adapter spec and a run request into a launch plan. Pure:
 * no file is written and nothing is spawned here; the host does both.
 *
 * Two invariants live here. The command line is an argument array in which
 * every value (prompt, model id, paths) is exactly one element, so untrusted
 * text can never become a flag. And the child environment is decided by the
 * auth mode: `subscription` strips every API-key variable the CLI knows, so a
 * signed-in CLI cannot silently bill an API account; `api-key` inherits only
 * the variables the request names.
 */
import { join } from "node:path";

import type { ChildEnvPlan, LaunchPlan, RunRequest } from "../types.js";
import type { AdapterSpec } from "./schema.js";
import { expandTemplate } from "./template.js";
import type { PlaceholderUse } from "./template.js";

/** The scratch-relative directory used as a throwaway configuration home. */
export const ISOLATED_HOME = "home";

function unique(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/** Expands `{scratch}` and `{scratch:<path>}` in a fixed environment value; everything else is literal. */
function expandScratch(value: string, scratchDir: string): string {
  const expanded = expandTemplate(value, (use) => {
    if (use.name !== "scratch")
      return `{${use.name}${use.argument === undefined ? "" : `:${use.argument}`}}`;
    return use.argument === undefined ? scratchDir : join(scratchDir, use.argument);
  });
  return expanded ?? value;
}

/**
 * The child environment for one run. Only adapter-specific names appear; the
 * process host adds its own base allowlist (PATH and the like) and never a
 * code-host credential.
 *
 * @throws {Error} when the adapter does not offer the requested auth mode.
 */
export function planEnv(spec: AdapterSpec, request: RunRequest): ChildEnvPlan {
  const mode = spec.auth[request.auth.mode];
  if (mode === undefined) {
    throw new Error(`This adapter does not offer the "${request.auth.mode}" auth mode.`);
  }
  const profileEnv = spec.profiles[request.profile]?.env ?? {};
  const configHome = request.auth.configHomeEnv ?? spec.auth.config_home_env;
  const known = [...spec.auth.api_key_env, ...(request.auth.apiKeyEnv ?? [])];
  const passthrough = [...mode.inherit, ...(request.auth.passthroughEnv ?? [])];
  const token = mode.token_env === undefined ? {} : { tokenEnv: mode.token_env };
  const set: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...mode.set, ...profileEnv })) {
    set[name] = expandScratch(value, request.scratchDir);
  }

  if (request.auth.mode === "subscription") {
    const inherit = configHome === undefined ? passthrough : [configHome, ...passthrough];
    const strip = unique(known);
    return {
      inherit: unique(inherit).filter((name) => !strip.includes(name)),
      set,
      strip,
      ...token,
    };
  }
  const inherit = unique([...(request.auth.apiKeyEnv ?? []), ...passthrough]);
  if (mode.isolate_config_home && configHome !== undefined) {
    set[configHome] = join(request.scratchDir, ISOLATED_HOME);
  }
  return { inherit, set, strip: unique(known).filter((name) => !inherit.includes(name)), ...token };
}

/**
 * Builds the launch plan for one run.
 *
 * `options` overrides the spec's option defaults for this runner; a name it
 * does not mention keeps the spec's default.
 *
 * @throws {Error} when the profile or the auth mode is not offered; the host
 * must then choose another runner rather than run with weaker settings.
 */
export function planLaunch(
  spec: AdapterSpec,
  command: string,
  request: RunRequest,
  options: Readonly<Record<string, boolean | undefined>> = {},
): LaunchPlan {
  const profile = spec.profiles[request.profile];
  if (profile === undefined) {
    throw new Error(`This adapter does not offer the "${request.profile}" profile.`);
  }
  const env = planEnv(spec, request);
  const authMode = spec.auth[request.auth.mode];
  const effort =
    request.effort === undefined ? undefined : (spec.effort_map[request.effort] ?? request.effort);

  const resolve = (use: PlaceholderUse): string | undefined => {
    switch (use.name) {
      case "model":
        return request.model;
      case "effort":
        return effort;
      case "cwd":
        return request.cwd;
      case "scratch":
        return use.argument === undefined
          ? request.scratchDir
          : join(request.scratchDir, use.argument);
      case "prompt":
        return request.prompt;
      case "prompt_file":
        return join(request.scratchDir, spec.prompt.file);
      case "file": {
        const file = spec.files[use.argument ?? ""];
        return file === undefined ? undefined : join(request.scratchDir, file.path);
      }
      default:
        return undefined;
    }
  };
  const expandGroup = (group: readonly string[]): string[] => {
    const out: string[] = [];
    for (const template of group) {
      const value = expandTemplate(template, resolve);
      if (value === undefined) return [];
      out.push(value);
    }
    return out;
  };

  const args: string[] = [];
  for (const group of spec.args) {
    const optionName =
      group.length === 1 ? /^\{option:([^{}]*)\}$/u.exec(group[0] ?? "")?.[1] : undefined;
    if (optionName !== undefined) {
      const option = spec.options[optionName];
      if (option !== undefined && (options[optionName] ?? option.default)) {
        args.push(...expandGroup(option.args));
      }
    } else if (group.length === 1 && group[0] === "{profile}") {
      args.push(...expandGroup(profile.args));
    } else if (group.length === 1 && group[0] === "{auth}") {
      args.push(...expandGroup(authMode?.args ?? []));
    } else args.push(...expandGroup(group));
  }

  const files = Object.values(spec.files).map((file) => ({ ...file }));
  if (spec.prompt.via === "file") files.push({ path: spec.prompt.file, content: request.prompt });
  if (authMode?.isolate_config_home === true) {
    files.push({ path: `${ISOLATED_HOME}/.keep`, content: "" });
  }

  return {
    command,
    args,
    ...(spec.prompt.via === "stdin" ? { stdin: request.prompt } : {}),
    ...(files.length > 0 ? { files } : {}),
    env,
  };
}
