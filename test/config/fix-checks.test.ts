import assert from "node:assert/strict";
import { test } from "node:test";

import { warnUncheckedFixes } from "../../src/cli/compose/startChecks.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";

/** What is said about the checks before a push, as `<kind> <setting>: <message>`. */
function said(more: Record<string, unknown>, repo: Record<string, unknown> = {}): string[] {
  const base = minimal();
  const defaults = { ...(base["defaults"] as Record<string, unknown>), ...more };
  const found = checkConfig({ ...base, defaults, repos: { "octo-org/widgets": repo } });
  assert.equal(found.ok, true, JSON.stringify(found.problems));
  return (["warnings", "notes"] as const).flatMap((kind) =>
    found[kind]
      .filter(({ path }) => /checks\.commands$|verify_checks$/u.test(path))
      .map(({ path, message }) => `${kind} ${path}: ${message}`),
  );
}
const commands = [{ name: "lint", run: ["pnpm", "lint"] }];

test("no commands is a warning: fixes are pushed without any test", () => {
  const [empty, ...more] = said({});
  assert.deepEqual(more, []);
  assert.match(empty ?? "", /^warnings \S+checks\.commands: is empty, .*without any test/u);
  assert.match(empty ?? "", /set fix\.verify_checks to false to accept this/u);
});

test("config check and the start of a worker name the same repositories", () => {
  const repos = {
    "octo-org/bare": {},
    "octo-org/tested": { checks: { commands } },
    "octo-org/accepted": { fix: { verify_checks: false } },
    "octo-org/reviewed": { fix: { enabled: false } },
    "octo-org/stopped": { mode: "off" },
    "octo-org/foreign": {},
  };
  const owned = Object.keys(repos).filter((slug) => slug !== "octo-org/foreign");
  const raw = { ...minimal(), repos, routing: { owned_repos: owned } };
  const warned = checkConfig(raw).warnings.filter(({ path }) => path.endsWith("checks.commands"));
  assert.deepEqual(
    warned.map(({ path }) => path),
    ['repos["octo-org/bare"].checks.commands'],
  );
  const lines: string[] = [];
  const capabilities = new Set(["workspace", "agent"] as const);
  warnUncheckedFixes(parseConfig(raw), { capabilities, warn: (text) => lines.push(text) });
  assert.match(lines.join(""), /UNCHECKED for octo-org\/bare: /u);
});

test("verify_checks false accepts it: a note and no warning, with and without commands", () => {
  for (const checks of [{}, { commands }]) {
    const [off, ...others] = said({ checks, fix: { verify_checks: false } });
    assert.deepEqual(others, []);
    assert.match(off ?? "", /^notes \S+fix\.verify_checks: is false, so Hail runs nothing/u);
  }
});

test("it says nothing with commands, without a fixer or for a repository that is off", () => {
  assert.deepEqual(said({ checks: { commands } }), []);
  assert.deepEqual(said({ fix: { enabled: false } }), []);
  assert.deepEqual(said({}, { mode: "off" }), []);
});
