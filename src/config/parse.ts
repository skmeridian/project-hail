import { parseDocument } from "yaml";
import type { Document } from "yaml";
import type { z } from "zod";
import { findSecrets, looksLikeSecret } from "../util/redact.js";
import { ConfigError } from "./errors.js";
import { IssueList } from "./issues.js";
import { isPlainObject } from "./merge.js";
import { resolveConfig } from "./resolve.js";
import { parseSecretRef } from "./schema/primitives.js";
import { root } from "./schema/root.js";
import type { HailConfig } from "./types.js";

/** Line and column (both 1-based) of an offset, counting `\n`, `\r\n` and a lone `\r` as one line break each. */
function position(text: string, offset: number): string {
  const before = text.slice(0, offset).split(/\r\n|\r|\n/u);
  const last = before.at(-1) ?? "";
  return `line ${String(before.length)}, column ${String(last.length + 1)}`;
}

/** The one way YAML is read here, as {@link readYaml} describes. `uniqueKeys` false: only to look into a broken text. */
export function parseYaml(text: string, uniqueKeys: boolean): Document.Parsed {
  return parseDocument(text.startsWith("\uFEFF") ? text.slice(1) : text, {
    version: "1.2",
    schema: "core",
    merge: false,
    uniqueKeys,
    prettyErrors: false,
    strict: true,
  });
}

/**
 * Reads YAML text into plain data. YAML features that make a file hard to
 * review are off: no merge keys, no custom tags, duplicate keys are errors,
 * and alias expansion is bounded. Messages give a position and never quote the source, so a syntax
 * error cannot leak a value.
 *
 * @throws {ConfigError} if the text is not valid YAML.
 */
export function readYaml(text: string): unknown {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const document = parseYaml(text, true);
  if (document.errors.length > 0) {
    const issues = new IssueList();
    for (const error of document.errors) {
      issues.add([], `YAML syntax error (${error.code}) at ${position(source, error.pos[0])}`);
    }
    throw new ConfigError(issues.all());
  }
  try {
    return document.toJS({ maxAliasCount: 50 }) as unknown;
  } catch {
    throw new ConfigError([
      { path: "", message: "YAML aliases expand too far or cannot be resolved" },
    ]);
  }
}

/** Settings that are a directory. A long path has the characters and the length of an opaque token. */
const DIRECTORIES: ReadonlySet<string> = new Set(["workspace.root", "workspace.host_root"]);

/** A public key names itself, so that a private one put there by mistake is still found. */
const PUBLIC_KEY = /^ed25519-public:[A-Za-z0-9_-]{43}$/u;

/**
 * True for a value that must not stand in the file. A directory is judged
 * folder by folder: `/srv/Data/hail-1/work` is not a token, but a token used
 * as the name of a folder is.
 */
function isInlineSecret(value: string, path: readonly PropertyKey[]): boolean {
  if (parseSecretRef(value) !== null) return false;
  if (path[2] === "public_keys" && PUBLIC_KEY.test(value)) return false;
  if (!DIRECTORIES.has(path.join(".")) || !/^([/\\]|[A-Za-z]:)/u.test(value)) {
    return looksLikeSecret(value);
  }
  return findSecrets(value).length > 0 || value.split(/[/\\]/u).some(looksLikeSecret);
}

/**
 * Finds values that look like a credential written into the file. Secrets
 * enter configuration only by reference, so anything shaped like a token is
 * refused, and the message names the setting without repeating the value.
 */
function findInlineSecrets(value: unknown, path: PropertyKey[], issues: IssueList): void {
  if (typeof value === "string") {
    if (isInlineSecret(value, path)) {
      issues.add(
        path,
        "looks like an inline secret; reference it instead with ${env:NAME} or file:<path>",
      );
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      findInlineSecrets(item, [...path, index], issues);
    });
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value))
      findInlineSecrets(item, [...path, key], issues);
  }
}

type SchemaIssue = z.core.$ZodIssue;

/** How far into the document an issue points; used to find the most specific branch of a union. */
function depth(issues: readonly SchemaIssue[]): number {
  return Math.max(0, ...issues.map((issue) => issue.path.length));
}

/** Settings that existed once, and what an operator who still has one should do. */
const REMOVED_SETTINGS: ReadonlyMap<string, string> = new Map([
  [
    "cleanup.delete_merged_branches",
    "no longer exists; remove it, and set merge.delete_branch under defaults or a repository to delete merged branches",
  ],
]);

/**
 * Turns schema issues into configuration issues with full paths.
 *
 * An unknown key becomes one problem per key. A bad mapping key reports why
 * the key is bad. For a value that matched no alternative, the alternative
 * that got furthest is the one the author most likely meant, so its problems
 * are reported; when none stands out, the general message is.
 */
function recordSchemaIssues(
  found: readonly SchemaIssue[],
  prefix: readonly PropertyKey[],
  issues: IssueList,
): void {
  for (const issue of found) {
    const path = [...prefix, ...issue.path];
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        const at = [...path, key];
        issues.add(at, REMOVED_SETTINGS.get(at.map(String).join(".")) ?? "unknown key");
      }
    } else if (issue.code === "invalid_key") {
      issues.add(path, `invalid key: ${issue.issues[0]?.message ?? issue.message}`);
    } else if (issue.code === "invalid_union" && issue.errors.length > 0) {
      const ranked = [...issue.errors].sort((a, b) => depth(b) - depth(a));
      const best = ranked[0] ?? [];
      const clear = depth(best) > 0 && depth(best) > depth(ranked[1] ?? []);
      if (clear) recordSchemaIssues(best, path, issues);
      else issues.add(path, issue.message);
    } else {
      issues.add(path, issue.message);
    }
  }
}

/**
 * Validates plain data as a configuration and returns the resolved, frozen
 * result. The order is deliberate: inline secrets are refused first, then the
 * schema (unknown keys, types, formats), then the rules that span settings.
 * Every problem of the failing stage is reported together.
 *
 * @throws {ConfigError} listing every problem found.
 */
export function parseConfig(raw: unknown): HailConfig {
  const issues = new IssueList();
  if (!isPlainObject(raw)) {
    issues.add([], "the document must be a mapping of settings");
    throw new ConfigError(issues.all());
  }
  findInlineSecrets(raw, [], issues);
  if (!issues.empty) throw new ConfigError(issues.all());

  const parsed = root.safeParse(raw);
  if (!parsed.success) {
    recordSchemaIssues(parsed.error.issues, [], issues);
    throw new ConfigError(issues.all());
  }
  const resolved = resolveConfig(parsed.data, raw);
  if ("issues" in resolved) throw new ConfigError(resolved.issues.all());
  return resolved.config;
}

/**
 * Parses and validates configuration from YAML text.
 *
 * @throws {ConfigError} if the text is not YAML or not a valid configuration.
 */
export function parseConfigText(text: string): HailConfig {
  return parseConfig(readYaml(text));
}
