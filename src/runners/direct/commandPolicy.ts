import { resolveWorkspacePath } from "./paths.js";
import { ToolError } from "./toolHost.js";

/**
 * The variable arguments an allow-list entry may permit. There is no
 * placeholder for "anything": an entry states the whole shape of the
 * invocation, and a placeholder never matches a value that starts with `-`,
 * so a model cannot turn a variable argument into an option.
 */
export const COMMAND_PLACEHOLDERS = {
  /** Exactly one workspace-relative path. */
  path: "{path}",
  /** One or more workspace-relative paths. Only as the last element of an entry. */
  paths: "{paths}",
  /** Exactly one free-text argument, such as a commit message. */
  text: "{text}",
} as const;

/** One element of an allow-list entry's argument shape. */
export type CommandArgPattern =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "path" | "paths" | "text" };

/**
 * One allow-list entry: a command and the WHOLE argument vector an
 * invocation must have. An invocation with more, fewer or different
 * arguments does not match; an entry is never a prefix.
 */
export interface AllowedCommand {
  /** The exact command name the model must give, such as `git`. */
  readonly command: string;
  /** The complete argument shape. Empty or absent: the command takes no arguments at all. */
  readonly args?: readonly CommandArgPattern[];
}

/**
 * An operating-system sandbox the operator has installed, given as the
 * argument vector that starts it. Every allow-listed command is appended to
 * it and so runs inside it. Hail cannot verify what the wrapper confines;
 * naming one is the operator's statement that it does.
 */
export interface SandboxWrapper {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * Programs that run code they are given: a file in the workspace, a script
 * named in a manifest, or another command line. A model that can edit the
 * workspace and then start one of these runs arbitrary code as the host
 * user, so none may be an allow-list entry unless an operating-system
 * sandbox wraps the command.
 *
 * The list covers the well-known names. It cannot be complete: any program
 * on an allow-list is an ordinary process, and the operator is responsible
 * for what else it can be made to do.
 */
const CODE_RUNNERS: ReadonlySet<string> = new Set([
  // Shells.
  ...["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "busybox"],
  ...["cmd", "powershell", "pwsh", "wsl", "cscript", "wscript", "mshta", "osascript"],
  // Interpreters and language runtimes.
  ...["node", "nodejs", "deno", "bun", "tsx", "ts-node", "python", "pypy", "ruby", "irb", "perl"],
  ...["php", "lua", "luajit", "java", "javaw", "jshell", "kotlin", "scala", "groovy", "julia"],
  ...["rscript", "r", "awk", "gawk", "mawk", "nawk", "sed", "tclsh", "expect", "swift", "elixir"],
  ...["erl", "racket", "guile", "sbcl", "clojure", "ghci", "runghc", "runhaskell", "dart"],
  // Package managers and build tools: they run scripts named in files the model can edit.
  ...["npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "bunx", "corepack", "pip", "pipx", "uv"],
  ...["uvx", "poetry", "pdm", "hatch", "pipenv", "conda", "mamba", "gem", "bundle", "bundler"],
  ...["rake", "composer", "cargo", "rustc", "go", "dotnet", "msbuild", "mvn", "mvnw", "gradle"],
  ...["gradlew", "ant", "sbt", "lein", "mix", "make", "gmake", "nmake", "cmake", "ninja", "bazel"],
  ...["just", "task", "invoke", "nx", "turbo", "lerna", "rush", "docker", "podman", "nix"],
  ...["gcc", "g++", "cc", "c++", "clang", "clang++", "tsc", "esbuild", "vite", "webpack", "rollup"],
  // Test runners and linters that load configuration or plugins as code.
  ...["jest", "vitest", "mocha", "ava", "tap", "jasmine", "karma", "playwright", "cypress"],
  ...["pytest", "tox", "nox", "unittest", "rspec", "phpunit", "eslint", "prettier", "ctest"],
  ...["pre-commit", "husky", "lint-staged"],
  // Programs whose job is to start another program.
  ...["env", "xargs", "sudo", "doas", "su", "nohup", "nice", "ionice", "time", "timeout", "watch"],
  ...["find", "parallel", "strace", "ltrace", "gdb", "lldb", "ssh", "start", "open", "xdg-open"],
  ...["script", "setsid", "stdbuf", "chroot", "unshare", "flock", "exec", "eval", "command"],
]);

/** The name a command resolves to for the refusal check: no directory, no Windows extension, no version suffix, lower case. */
function programName(command: string): string {
  const base = (command.split(/[\\/]/u).at(-1) ?? command).toLowerCase();
  const bare = base.replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/u, "");
  // `python3`, `python3.12`, `ruby3.3`, `node22`, `pip3`.
  return bare.replace(/[\d.]+$/u, "") || bare;
}

/**
 * True for a command that runs code it is handed: a shell, an interpreter, a
 * package-manager or build script runner, a test runner, a launcher of other
 * programs, or a relative path (which would resolve to a file the model can
 * write). Pure.
 */
export function runsArbitraryCode(command: string): boolean {
  const relativePath =
    /[\\/]/u.test(command) && !command.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(command);
  return relativePath || command.startsWith(".") || CODE_RUNNERS.has(programName(command));
}

/**
 * Turns one configured entry, the command followed by its argument shape,
 * into an {@link AllowedCommand}. Throws for an entry that cannot be honoured
 * safely:
 *
 * - no command, or a NUL character anywhere;
 * - a command that runs code it is handed ({@link runsArbitraryCode}) when no
 *   sandbox wrapper is configured;
 * - `{paths}` anywhere but last, or an unknown `{...}` placeholder, which is
 *   far more likely a typing mistake than a literal argument.
 *
 * Pure.
 */
export function parseAllowedCommand(
  entry: readonly string[],
  options: { readonly sandboxed: boolean },
): AllowedCommand {
  const [command, ...shape] = entry;
  if (command === undefined || command === "") {
    throw new Error("an allowed command must start with a command name");
  }
  if (entry.some((part) => part.includes("\0"))) {
    throw new Error("an allowed command must not contain a NUL character");
  }
  if (/^\{.*\}$/u.test(command)) {
    throw new Error("the command itself cannot be a placeholder");
  }
  if (!options.sandboxed && runsArbitraryCode(command)) {
    throw new Error(
      `${command} runs code it is given (a shell, an interpreter, a script or test runner, or a file in the workspace); ` +
        "it can be allowed only when an operating-system sandbox wrapper is configured",
    );
  }
  const args = shape.map((part, index): CommandArgPattern => {
    if (part === COMMAND_PLACEHOLDERS.path) return { kind: "path" };
    if (part === COMMAND_PLACEHOLDERS.text) return { kind: "text" };
    if (part === COMMAND_PLACEHOLDERS.paths) {
      if (index !== shape.length - 1) {
        throw new Error(`${COMMAND_PLACEHOLDERS.paths} must be the last element of an entry`);
      }
      return { kind: "paths" };
    }
    if (/^\{.*\}$/u.test(part)) {
      throw new Error(
        `unknown placeholder ${part}; the placeholders are ${Object.values(COMMAND_PLACEHOLDERS).join(", ")}`,
      );
    }
    return { kind: "literal", value: part };
  });
  return { command, args };
}

/** Renders an allow-list entry for the tool description, placeholders as configured. Pure. */
export function describeCommand(entry: AllowedCommand): string {
  return [
    entry.command,
    ...(entry.args ?? []).map((arg) =>
      arg.kind === "literal" ? arg.value : COMMAND_PLACEHOLDERS[arg.kind],
    ),
  ].join(" ");
}

/** A variable argument is never an option and never empty. */
function plainValue(value: string): boolean {
  return value !== "" && !value.startsWith("-");
}

/** A workspace-relative path, checked lexically; undefined when it is not one. */
function pathValue(root: string, value: string): string | undefined {
  if (!plainValue(value)) return undefined;
  try {
    return resolveWorkspacePath(root, value).relative;
  } catch (error) {
    if (error instanceof ToolError) return undefined;
    throw error;
  }
}

/**
 * Matches a model-supplied argument vector against ONE entry's whole shape
 * and returns the arguments to start the process with, or undefined when the
 * vector does not fit. Literals must be equal; a placeholder takes exactly
 * its own position (`{paths}` takes every remaining argument, at least one);
 * a placeholder value never starts with `-`; a path value must be a relative
 * path that stays inside the workspace and outside version-control metadata,
 * and is passed on in its normalised form. Pure.
 */
export function matchCommandArgs(
  entry: AllowedCommand,
  args: readonly string[],
  root: string,
): readonly string[] | undefined {
  const shape = entry.args ?? [];
  const variadic = shape.at(-1)?.kind === "paths";
  if (variadic ? args.length < shape.length : args.length !== shape.length) return undefined;
  const out: string[] = [];
  for (const [index, value] of args.entries()) {
    const pattern = shape[Math.min(index, shape.length - 1)];
    if (pattern === undefined) return undefined;
    if (pattern.kind === "literal") {
      if (value !== pattern.value) return undefined;
      out.push(value);
    } else if (pattern.kind === "text") {
      if (!plainValue(value)) return undefined;
      out.push(value);
    } else {
      const relative = pathValue(root, value);
      if (relative === undefined) return undefined;
      out.push(relative);
    }
  }
  return out;
}
