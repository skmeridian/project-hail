import assert from "node:assert/strict";
import { ConfigError } from "../../src/config/errors.js";
import type { ConfigIssue } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/parse.js";

/** A plain mapping, as YAML produces it. */
export type Raw = Record<string, unknown>;

/**
 * The smallest valid configuration, as plain data. Every value is invented.
 * `patch` is layered on top key by key (one level), so a test states only
 * what it is about.
 */
export function minimal(patch: Raw = {}): Raw {
  return {
    version: 1,
    forges: {
      main: {
        kind: "github",
        auth: { type: "app", app_id: 1001, private_key: "${env:HAIL_APP_KEY}" },
        bot_id: "4000",
        webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
      },
    },
    agents: {
      helper: { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } },
    },
    defaults: {
      trust: { maintainers: [{ id: "1001", login: "alice" }] },
      roles: { review: { agents: ["helper"] }, fix: { agents: ["helper"] } },
    },
    repos: { "octo-org/widgets": {} },
    ...patch,
  };
}

/** Parses and returns the issues of the expected failure. Fails the test when parsing succeeds. */
export function issuesOf(raw: unknown): readonly ConfigIssue[] {
  try {
    parseConfig(raw);
  } catch (error) {
    assert.ok(error instanceof ConfigError, "expected a ConfigError");
    return error.issues;
  }
  return assert.fail("expected the configuration to be rejected");
}

/** Asserts that parsing fails with a problem at exactly `path` whose message matches. */
export function assertIssue(raw: unknown, path: string, message: RegExp): void {
  const issues = issuesOf(raw);
  const hit = issues.find((issue) => issue.path === path && message.test(issue.message));
  assert.ok(hit, `no issue at ${path} matching ${String(message)}; got ${JSON.stringify(issues)}`);
}

/** The resolved view of the fixture's only repository. */
export function widgets(raw: unknown) {
  const repo = parseConfig(raw).repos["octo-org/widgets"];
  assert.ok(repo, "the fixture repository is missing");
  return repo;
}
