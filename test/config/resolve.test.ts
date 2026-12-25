import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasPath, mergeOverrides } from "../../src/config/merge.js";
import { parseConfig } from "../../src/config/parse.js";
import { configFor } from "../../src/config/resolve.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

/** The minimal fixture with extra `defaults` sections and one repository's overrides. */
function layered(defaults: Raw, overrides: Raw, more: Raw = {}): Raw {
  const base = minimal();
  return {
    ...base,
    ...more,
    defaults: { ...(base["defaults"] as Raw), ...defaults },
    repos: { "octo-org/widgets": overrides, "octo-org/gadgets": {} },
  };
}

describe("per-repository resolution", () => {
  it("layers a repository's overrides over defaults, key by key", () => {
    const config = parseConfig(
      layered(
        { merge: { strategy: "merge", delete_branch: true }, review: { max_rounds: 4 } },
        { merge: { strategy: "rebase" } },
      ),
    );
    const repo = configFor(config, "octo-org/widgets");
    assert.equal(repo?.merge.strategy, "rebase");
    assert.equal(repo?.merge.delete_branch, true, "a sibling key set in defaults survives");
    assert.equal(repo?.review.max_rounds, 4);
    assert.equal(configFor(config, "octo-org/gadgets")?.merge.strategy, "merge");
  });

  it("does not let a schema default in a repository entry hide a value from defaults", () => {
    // The entry sets one key of `checks`; the schema would fill in `allow_no_checks: false` for it.
    const repo = widgets(
      layered({ checks: { allow_no_checks: true } }, { checks: { required: ["build"] } }),
    );
    assert.equal(repo.checks.allow_no_checks, true);
    assert.deepEqual(repo.checks.required, ["build"]);
  });

  it("replaces lists whole", () => {
    const repo = widgets(
      layered({ checks: { required: ["build", "lint"] } }, { checks: { required: ["test"] } }),
    );
    assert.deepEqual(repo.checks.required, ["test"]);
  });

  it("replaces the consent policy whole, so one mode's fields never leak into another", () => {
    const repo = widgets(
      layered({ consent: { mode: "label", label: "ship-it" } }, { consent: { mode: "command" } }),
    );
    assert.deepEqual(repo.consent, { mode: "command", on: "bot:on", off: "bot:off" });
  });

  it("lets a repository carry its own allowlist and falls back to it for command authors", () => {
    const repo = widgets(layered({}, { trust: { maintainers: ["1002"] } }));
    assert.deepEqual(repo.trust.maintainers, [{ id: "1002" }]);
    assert.deepEqual(repo.trust.command_authors, [{ id: "1002" }]);
  });

  it("says whether a problem came from the repository entry or from defaults", () => {
    assertIssue(
      layered({}, { roles: { review: { agents: ["nobody"] } } }),
      'repos["octo-org/widgets"].roles.review.agents[0]',
      /not configured under agents/u,
    );
    assertIssue(
      layered({ roles: { review: { agents: ["nobody"] }, fix: { agents: ["helper"] } } }, {}),
      "defaults.roles.review.agents[0]",
      /not configured under agents/u,
    );
  });

  it("finds a repository without regard to letter case, and nothing that is not listed", () => {
    const config = parseConfig(minimal());
    assert.equal(configFor(config, "Octo-Org/Widgets")?.slug, "octo-org/widgets");
    assert.equal(configFor(config, "octo-org/other"), undefined);
    assert.equal(configFor(config, "constructor"), undefined);
    assertIssue(
      minimal({ repos: { "octo-org/widgets": {}, "Octo-Org/Widgets": {} } }),
      'repos["Octo-Org/Widgets"]',
      /letter case/u,
    );
  });

  it("returns a frozen configuration without the raw defaults", () => {
    const config = parseConfig(minimal());
    assert.ok(Object.isFrozen(config));
    assert.ok(Object.isFrozen(config.repos["octo-org/widgets"]?.merge.windows));
    assert.ok(!("defaults" in config));
  });
});

describe("forges and repositories", () => {
  const second = {
    kind: "gitlab",
    base_url: "https://git.example.test",
    auth: { type: "token", token: "${env:HAIL_SECOND_TOKEN}" },
    bot_id: "5000",
    webhook: { enabled: false },
    polling: { enabled: true },
  };
  const two = (more: Raw = {}): Raw => {
    const base = minimal();
    return { ...base, forges: { ...(base["forges"] as Raw), second }, ...more };
  };

  it("needs a named default forge once there are several", () => {
    assertIssue(two(), "default_forge", /required when more than one forge/u);
    assertIssue(two({ default_forge: "third" }), "default_forge", /not configured/u);
    const config = parseConfig(
      two({
        default_forge: "main",
        repos: { "octo-org/widgets": {}, "octo-group/sub/gears": { forge: "second" } },
      }),
    );
    assert.equal(configFor(config, "octo-org/widgets")?.forge, "main");
    assert.equal(configFor(config, "octo-group/sub/gears")?.forge, "second");
  });

  it("rejects a repository on an unknown forge", () => {
    assertIssue(
      minimal({ repos: { "octo-org/widgets": { forge: "elsewhere" } } }),
      'repos["octo-org/widgets"].forge',
      /not configured under forges/u,
    );
  });

  it("requires a way for events to arrive and a secret for webhooks", () => {
    const forge = (patch: Raw): Raw => ({ forges: { main: { ...second, ...patch } } });
    assertIssue(
      minimal(forge({ webhook: {}, polling: {} })),
      "forges.main.webhook.secret",
      /required/u,
    );
    assertIssue(
      minimal(forge({ polling: { enabled: false } })),
      "forges.main",
      /neither webhooks nor polling/u,
    );
  });

  it("matches the identity type to the forge kind and refuses URLs with credentials", () => {
    assertIssue(
      minimal({
        forges: {
          main: { ...second, auth: { type: "app", app_id: 7, private_key: "file:key.pem" } },
        },
      }),
      "forges.main.auth.type",
      /not available for a forge of kind gitlab/u,
    );
    assertIssue(
      minimal({ forges: { main: { ...second, base_url: "ftp://git.example.test" } } }),
      "forges.main.base_url",
      /http\(s\) URL/u,
    );
  });
});

describe("mergeOverrides", () => {
  it("is pure and ignores keys that could reach a prototype", () => {
    const base = { a: { b: 1, c: [1, 2] } };
    const override = JSON.parse('{"a":{"c":[3]},"__proto__":{"polluted":true}}') as unknown;
    const merged = mergeOverrides(base, override);
    assert.deepEqual(merged, { a: { b: 1, c: [3] } });
    assert.deepEqual(base, { a: { b: 1, c: [1, 2] } });
    assert.equal(({} as Raw)["polluted"], undefined);
  });

  it("knows which paths a value has", () => {
    assert.ok(hasPath({ a: [{ b: null }] }, ["a", 0, "b"]));
    assert.ok(!hasPath({ a: [] }, ["a", 0]));
    assert.ok(!hasPath({}, ["toString"]));
  });
});
