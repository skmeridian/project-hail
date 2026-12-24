import { formatDuration } from "../util/duration.js";
import { looksLikeSecret } from "../util/redact.js";
import { isSecretName } from "./declarations.js";
import { stripSecretReferences } from "./references.js";
import type { ConfigString, SecretReference } from "./references.js";
import type { SecretStatus } from "./types.js";

/** A secret that is referenced but not declared, with every place that refers to it. */
export interface UndeclaredSecret {
  readonly name: string;
  readonly paths: readonly string[];
}

/** The result of {@link auditSecrets}. Paths and names only; no finding carries a value. */
export interface SecretsAudit {
  /** Referenced with `${secret:NAME}` but missing from the `secrets:` section. Loading must fail. */
  readonly undeclared: readonly UndeclaredSecret[];
  /** Declared but referenced nowhere. A warning: an unused credential should not be provisioned. */
  readonly unused: readonly string[];
  /** Configuration paths whose value looks like a credential written inline. Loading must fail. */
  readonly inline: readonly string[];
  /** Configuration paths holding a `${secret:...}` reference whose name is malformed. Loading must fail. */
  readonly malformed: readonly string[];
  /** True when nothing must stop the configuration from loading (unused secrets do not). */
  readonly ok: boolean;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Checks the one-place rule for secrets. Pure.
 *
 * @param declared the names in the `secrets:` section
 * @param references every `${secret:NAME}` use found in the configuration
 * @param configValues every string value of the configuration OUTSIDE the `secrets:` section
 *
 * Invariants: a value is judged only after its references are removed, so a
 * URL whose password is a reference is not flagged; a finding names a path,
 * never a value; the result is sorted, so the report is stable.
 */
export function auditSecrets(
  declared: readonly string[],
  references: readonly SecretReference[],
  configValues: readonly ConfigString[],
): SecretsAudit {
  const declaredSet = new Set(declared);
  const used = new Set<string>();
  const missing = new Map<string, Set<string>>();
  const malformed = new Set<string>();
  for (const reference of references) {
    if (!isSecretName(reference.name)) {
      malformed.add(reference.path);
      continue;
    }
    used.add(reference.name);
    if (declaredSet.has(reference.name)) continue;
    const paths = missing.get(reference.name) ?? new Set<string>();
    paths.add(reference.path);
    missing.set(reference.name, paths);
  }
  const undeclared = [...missing.entries()]
    .map(([name, paths]) => ({ name, paths: [...paths].sort(byText) }))
    .sort((a, b) => byText(a.name, b.name));
  const unused = declared.filter((name) => !used.has(name)).sort(byText);
  const inline = [
    ...new Set(
      configValues
        .filter(({ value }) => looksLikeSecret(stripSecretReferences(value)))
        .map(({ path }) => path),
    ),
  ].sort(byText);
  const malformedPaths = [...malformed].sort(byText);
  return {
    undeclared,
    unused,
    inline,
    malformed: malformedPaths,
    ok: undeclared.length === 0 && inline.length === 0 && malformedPaths.length === 0,
  };
}

/**
 * Groups references into the components that use each secret. A component is
 * the first `depth` segments of the configuration path (`forges.main` for a
 * reference at `forges.main.token`). Pure; the lists are sorted and distinct.
 */
export function secretUsage(
  references: readonly SecretReference[],
  depth = 2,
): Map<string, string[]> {
  const usage = new Map<string, Set<string>>();
  for (const { name, path } of references) {
    const component = path.split(".").slice(0, Math.max(1, depth)).join(".");
    const set = usage.get(name) ?? new Set<string>();
    set.add(component);
    usage.set(name, set);
  }
  return new Map([...usage.entries()].map(([name, set]) => [name, [...set].sort(byText)]));
}

function age(resolvedAt: Date | undefined, now: Date): string {
  if (resolvedAt === undefined) return "-";
  const seconds = Math.max(0, Math.floor((now.getTime() - resolvedAt.getTime()) / 1000));
  return seconds === 0 ? "now" : formatDuration(seconds * 1000);
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

/**
 * Renders `hail secrets check`: one line per declared secret with its source,
 * whether it resolves, how long ago it was resolved and which components use
 * it, followed by the reason for each failure.
 *
 * Invariant: built only from names, sources, states and ages. There is no
 * value in its input, so there can be none in its output. Lines are joined
 * with `\n`.
 */
export function formatSecretsCheck(
  statuses: readonly SecretStatus[],
  usage: ReadonlyMap<string, readonly string[]>,
  now: Date,
): string {
  if (statuses.length === 0) return "No secrets are declared.";
  const rows: string[][] = [["NAME", "SOURCE", "STATE", "AGE", "USED BY"]];
  for (const status of statuses) {
    const users = usage.get(status.name) ?? [];
    rows.push([
      status.name,
      status.experimental ? `${status.source} (experimental)` : status.source,
      status.state,
      age(status.resolvedAt, now),
      users.length === 0 ? "(unused)" : users.join(", "),
    ]);
  }
  const lines = table(rows);
  const failed = statuses.filter(
    (status) => status.state !== "ok" && status.state !== "unresolved",
  );
  for (const status of failed) {
    lines.push(`${status.name}: ${status.error ?? status.state}`);
  }
  const resolved = statuses.filter((status) => status.state === "ok").length;
  lines.push(`${String(resolved)} of ${String(statuses.length)} secrets resolve.`);
  return lines.join("\n");
}

/**
 * Renders `hail secrets audit`. Names and configuration paths only.
 * Lines are joined with `\n`.
 */
export function formatSecretsAudit(audit: SecretsAudit): string {
  const lines: string[] = [];
  for (const { name, paths } of audit.undeclared) {
    lines.push(`error: secret '${name}' is referenced at ${paths.join(", ")} but not declared`);
  }
  for (const path of audit.malformed) {
    lines.push(`error: ${path} has a \${secret:NAME} reference with a malformed name`);
  }
  for (const path of audit.inline) {
    lines.push(
      `error: ${path} looks like an inline secret; declare it under secrets and refer to it as \${secret:NAME}`,
    );
  }
  for (const name of audit.unused) {
    lines.push(`warning: secret '${name}' is declared but not used`);
  }
  if (lines.length === 0) return "Secrets audit: no problems found.";
  lines.push(audit.ok ? "Secrets audit: warnings only." : "Secrets audit: failed.");
  return lines.join("\n");
}
