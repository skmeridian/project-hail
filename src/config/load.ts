import { ConfigError } from "./errors.js";
import { parseConfig, readYaml } from "./parse.js";
import { parseSecretRef } from "./schema/primitives.js";
import type { HailConfig } from "./types.js";

/** The file-system boundary of configuration loading. Tests use an in-memory fake. */
export interface ConfigFiles {
  /** Reads a file as UTF-8 text. Rejects when it cannot be read. */
  readText(path: string): Promise<string>;
  /** Names and modification times of regular files directly in a directory. */
  listFiles?(
    path: string,
  ): Promise<readonly { readonly name: string; readonly modifiedAt: Date }[]>;
}

/** The environment as a lookup of names. Values are read, never logged. */
export type ConfigEnv = Readonly<Record<string, string | undefined>>;

/** Environment variable holding the whole configuration: inline YAML, or base64 of it. */
export const ENV_INLINE = "HAIL_CONFIG";
/** Environment variable naming the configuration file. */
export const ENV_FILE = "HAIL_CONFIG_FILE";
/** The file read when nothing else says where the configuration is. */
export const DEFAULT_FILE = "hail.config.yaml";

/** Where a configuration came from. Safe to log: it names the source, never its content. */
export type ConfigOrigin =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly chosenBy: "option" | "env" | "default";
    }
  | {
      readonly kind: "env";
      readonly name: typeof ENV_INLINE;
      readonly encoding: "yaml" | "base64";
    };

/** What {@link loadConfig} needs. */
export interface LoadOptions {
  /** An explicit file path (the `--config` option). Wins over the environment. */
  readonly path?: string;
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
}

function fail(message: string): never {
  throw new ConfigError([{ path: "", message }]);
}

const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/u;

/**
 * Decodes the inline configuration variable. YAML that is a mapping always
 * contains `:`, which base64 never does, so the two cannot be confused: a
 * value made only of base64 characters (optionally after a `base64:` prefix)
 * is decoded, anything else is YAML. Base64 exists because many platforms
 * cannot carry a multi-line value in an environment variable.
 *
 * @throws {ConfigError} if the value claims to be base64 and is not, or does not decode to UTF-8.
 */
export function decodeInline(value: string): { text: string; encoding: "yaml" | "base64" } {
  const trimmed = value.trim();
  const prefixed = trimmed.startsWith("base64:");
  const body = (prefixed ? trimmed.slice("base64:".length) : trimmed).replace(/\s+/gu, "");
  if (!prefixed && !BASE64_RE.test(body)) return { text: value, encoding: "yaml" };
  if (!BASE64_RE.test(body)) fail(`${ENV_INLINE} has a base64: prefix but is not valid base64`);
  try {
    const bytes = Buffer.from(body.replace(/-/gu, "+").replace(/_/gu, "/"), "base64");
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "base64" };
  } catch {
    return fail(`${ENV_INLINE} is base64 but does not decode to UTF-8 text`);
  }
}

/**
 * Decides where the configuration comes from. Pure. Order: the explicit
 * path, then the environment, then the default file. Setting both
 * environment variables is an error rather than a silent preference, because
 * the loser might be the one the operator meant.
 *
 * @throws {ConfigError} if both environment variables are set.
 */
export function chooseOrigin(options: Pick<LoadOptions, "path" | "env">): ConfigOrigin {
  if (options.path !== undefined && options.path !== "") {
    return { kind: "file", path: options.path, chosenBy: "option" };
  }
  const inline = options.env[ENV_INLINE];
  const file = options.env[ENV_FILE];
  const hasInline = inline !== undefined && inline.trim() !== "";
  const hasFile = file !== undefined && file.trim() !== "";
  if (hasInline && hasFile) fail(`set either ${ENV_INLINE} or ${ENV_FILE}, not both`);
  if (hasInline) return { kind: "env", name: ENV_INLINE, encoding: decodeInline(inline).encoding };
  if (hasFile) return { kind: "file", path: file.trim(), chosenBy: "env" };
  return { kind: "file", path: DEFAULT_FILE, chosenBy: "default" };
}

/**
 * Loads the configuration from a file or entirely from the environment, so
 * the same build runs on a virtual machine, in a container and in a
 * serverless function with no file system.
 *
 * @throws {ConfigError} if the source cannot be read or the configuration is invalid.
 */
export async function loadConfig(
  options: LoadOptions,
): Promise<{ readonly config: HailConfig; readonly raw: unknown; readonly origin: ConfigOrigin }> {
  const origin = chooseOrigin(options);
  if (origin.kind === "env") {
    const raw = readYaml(decodeInline(options.env[ENV_INLINE] ?? "").text);
    return { config: parseConfig(raw), raw, origin };
  }
  let text: string;
  try {
    text = await options.files.readText(origin.path);
  } catch {
    const what =
      origin.chosenBy === "env"
        ? `the file named by ${ENV_FILE}`
        : origin.chosenBy === "default"
          ? `${DEFAULT_FILE} in the working directory (set ${ENV_INLINE} or ${ENV_FILE}, or pass a path)`
          : "the configuration file given on the command line";
    return fail(`cannot read ${what}`);
  }
  const raw = readYaml(text);
  return { config: parseConfig(raw), raw, origin };
}

/**
 * Reads the secret an `${env:NAME}` or `file:<path>` reference points to, at
 * the moment it is needed. A `${secret:NAME}` reference is refused: declared
 * secrets have one way out, the secret resolver. A
 * value from a file loses one trailing line break. The error names the
 * variable or says "file"; it never includes a value.
 *
 * @throws {ConfigError} if the reference is malformed, or the variable or file is missing or empty.
 */
export async function readSecret(
  reference: string,
  source: { readonly env: ConfigEnv; readonly files: ConfigFiles },
): Promise<string> {
  const ref = parseSecretRef(reference);
  if (ref === null) {
    return fail("a secret must be referenced as ${secret:NAME}, ${env:NAME} or file:<path>");
  }
  if (ref.source === "secret") {
    return fail(
      `secret ${ref.name} is declared under secrets and is read through the secret resolver`,
    );
  }
  if (ref.source === "env") {
    const value = source.env[ref.name];
    if (value === undefined || value === "") {
      return fail(`environment variable ${ref.name} is not set`);
    }
    return value;
  }
  let content: string;
  try {
    content = await source.files.readText(ref.path);
  } catch {
    return fail("a secret file named in the configuration cannot be read");
  }
  const value = content.replace(/\r?\n$/u, "");
  if (value === "") return fail("a secret file named in the configuration is empty");
  return value;
}
