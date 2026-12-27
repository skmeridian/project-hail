import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACTIONS } from "../../src/authz/types.js";
import { buildPermissionMatrix, DEFAULT_PERMISSION_MATRIX } from "../../src/authz/matrix.js";
import { secretDeclarations } from "../../src/config/checks/secrets.js";
import { ConfigError } from "../../src/config/errors.js";
import { readSecret } from "../../src/config/load.js";
import { parseConfig } from "../../src/config/parse.js";
import { routeRepo } from "../../src/config/resolve.js";
import { AUTHZ_ACTIONS, DEFAULT_PERMISSIONS } from "../../src/config/schema/access.js";
import { parseSecretRef } from "../../src/config/schema/primitives.js";
import { assertIssue, issuesOf, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

/** The fixture with its forge credentials taken from declared secrets. */
function withSecrets(secrets: Raw, patch: Raw = {}): Raw {
  return minimal({
    secrets,
    forges: {
      main: {
        kind: "github",
        auth: { type: "app", app_id: 1001, private_key: "${secret:app_key}" },
        bot_id: "4000",
        webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
      },
    },
    ...patch,
  });
}

/** The fixture's defaults with extra per-repository sections. */
function withDefaults(sections: Raw): Raw {
  const base = minimal();
  return { ...base, defaults: { ...(base["defaults"] as Raw), ...sections } };
}

describe("secrets and ${secret:NAME}", () => {
  it("accepts a declared secret wherever a reference is allowed", () => {
    const config = parseConfig(
      withSecrets({ app_key: "env:HAIL_APP_KEY", hook: { source: "file:/run/secrets/hook" } }),
    );
    assert.deepEqual(Object.keys(config.secrets), ["providers", "app_key", "hook"]);
    assert.deepEqual(parseSecretRef("${secret:app_key}"), { source: "secret", name: "app_key" });
    assert.deepEqual(
      secretDeclarations(config.secrets).map((declared) => declared.name),
      ["app_key", "hook"],
    );
  });

  it("refuses a reference to a secret that is not declared, without echoing the name", () => {
    const raw = withSecrets({ other: "env:HAIL_OTHER" });
    assertIssue(raw, "forges.main.auth.private_key", /not declared under secrets/u);
    assert.ok(!JSON.stringify(issuesOf(raw)).includes("app_key"));
  });

  it("delegates declaration rules to the secrets module", () => {
    assertIssue(
      withSecrets({ app_key: { source: "exec:vault-cli" } }),
      "secrets.app_key",
      /exec source needs a command/u,
    );
    assertIssue(withSecrets({ app_key: "nowhere" }), "secrets.app_key", /no valid scheme/u);
    assertIssue(
      withSecrets({ app_key: { source: "env:A", comand: ["x"] } }),
      "secrets.app_key.comand",
      /unknown key/u,
    );
  });

  it("checks the options of HTTP secret providers", () => {
    const providers = (options: Raw): Raw =>
      withSecrets({ app_key: "env:HAIL_APP_KEY", providers: options });
    const config = parseConfig(
      providers({ vault: { address: "https://vault.example.test", token: "${secret:app_key}" } }),
    );
    assert.equal(config.secrets.providers.vault?.allow_insecure, false);
    assertIssue(
      providers({ azure: { identity: "client-credentials", tenant_id: "t-1" } }),
      "secrets.providers.azure.client_secret",
      /required for client-credentials/u,
    );
    assertIssue(
      providers({ vault: { address: "https://vault.example.test", token: "${secret:nope}" } }),
      "secrets.providers.vault.token",
      /not declared/u,
    );
    assertIssue(providers({ consul: {} }), "secrets.providers.consul", /unknown key/u);
  });

  it("does not read a declared secret outside the resolver", async () => {
    const source = { env: {}, files: { readText: () => Promise.reject(new Error("unused")) } };
    await assert.rejects(readSecret("${secret:app_key}", source), ConfigError);
  });
});

describe("observability, policy and supervisor", () => {
  it("defaults to stdout logs, no metrics exporter and no traces", () => {
    const config = parseConfig(minimal());
    assert.deepEqual(config.observability.logs.sinks, [{ type: "stdout" }]);
    assert.deepEqual(config.observability.metrics, { exporter: "none" });
    assert.equal(config.observability.traces.enabled, false);
    assert.deepEqual(config.policy.plugins, []);
    assert.equal(config.supervisor.enabled, false);
  });

  it("takes a credential for a telemetry receiver by reference only, and names no value", () => {
    const literal = "invented-literal-value";
    const endpoint = "https://collector.example.test";
    const places: [string, (headers: Raw) => Raw][] = [
      ["metrics", (headers) => ({ metrics: { exporter: "otlp", endpoint, headers } })],
      ["traces", (headers) => ({ traces: { headers } })],
      ["logs.sinks[0]", (headers) => ({ logs: { sinks: [{ type: "otlp", endpoint, headers }] } })],
    ];
    for (const [at, observability] of places) {
      const config = (value: string): Raw =>
        minimal({
          observability: observability({ "x-team": "widgets", "x-api-key": value }),
          secrets: { telemetry: "env:HAIL_TELEMETRY_TOKEN" },
        });
      assert.doesNotThrow(() => parseConfig(config("${secret:telemetry}")));
      const issues = issuesOf(config(literal));
      assert.equal(issues.length, 1);
      assert.match(JSON.stringify(issues), /must be a secret reference/u);
      assert.ok(JSON.stringify(issues).includes(`observability.${at}.headers`), at);
      assert.ok(!JSON.stringify(issues).includes(literal));
    }
  });

  it("gives each metrics exporter its own options and rejects another's", () => {
    const metrics = (value: Raw): Raw => minimal({ observability: { metrics: value } });
    assert.deepEqual(parseConfig(metrics({ exporter: "statsd" })).observability.metrics, {
      exporter: "statsd",
      host: "127.0.0.1",
      port: 8125,
      dialect: "statsd",
      prefix: "hail",
    });
    assert.deepEqual(parseConfig(metrics({ exporter: "prometheus" })).observability.metrics, {
      exporter: "prometheus",
      host: "127.0.0.1",
      port: 9464,
      path: "/metrics",
    });
    assertIssue(
      metrics({ exporter: "prometheus", path: "metrics" }),
      "observability.metrics.path",
      /must be a URL path/u,
    );
    assertIssue(
      metrics({ exporter: "prometheus", interval: "60s" }),
      "observability.metrics.interval",
      /unknown key/u,
    );
    assertIssue(metrics({ exporter: "otlp" }), "observability.metrics.endpoint", /./u);
    assertIssue(
      minimal({ observability: { traces: { enabled: true } } }),
      "observability.traces.endpoint",
      /required while traces are enabled/u,
    );
  });

  it("accepts file and OTLP log sinks, policy plugins and supervisor settings", () => {
    const config = parseConfig(
      minimal({
        observability: {
          logs: {
            sinks: [
              { type: "file", path: "logs/hail.jsonl" },
              { type: "otlp", endpoint: "https://collector.example.test/v1/logs" },
            ],
          },
        },
        policy: { plugins: ["./policy/team-rules.mjs"] },
        supervisor: { enabled: true, version_file: "current/VERSION" },
      }),
    );
    assert.equal(config.observability.logs.sinks[0]?.type, "file");
    assert.deepEqual(config.policy.plugins, ["./policy/team-rules.mjs"]);
    assert.equal(config.supervisor.health_timeout, "2m");
  });
});

describe("authz", () => {
  it("mirrors the actions and defaults of the authorization module", () => {
    assert.deepEqual([...AUTHZ_ACTIONS], [...ACTIONS]);
    assert.deepEqual(DEFAULT_PERMISSIONS, DEFAULT_PERMISSION_MATRIX);
  });

  it("denies by default: only trust.maintainers hold a role, with the safe matrix", () => {
    const { authz, trust } = widgets(minimal());
    assert.deepEqual(authz.roles.maintainer.users, [{ id: "1001", login: "alice" }]);
    assert.deepEqual(authz.roles.contributor.users, []);
    assert.deepEqual(authz.permissions, DEFAULT_PERMISSIONS);
    assert.equal(authz.fork_policy, "ignore");
    assert.equal(authz.forge_permission.enabled, false);
    assert.deepEqual(authz.rate_limits.per_actor, { max: 10, window: "1h" });
    assert.deepEqual(trust.command_authors, [{ id: "1001", login: "alice" }]);
    assert.deepEqual(buildPermissionMatrix(authz.permissions).problems, []);
  });

  it("refuses a role for read access, which everybody has on a public repository", () => {
    for (const read of ["contributor", "maintainer"]) {
      assertIssue(
        withDefaults({ authz: { forge_permission: { enabled: true, read } } }),
        "defaults.authz.forge_permission.read",
        /must be none.*List the accounts.*triage or write role/u,
      );
    }
    const { authz } = widgets(withDefaults({ authz: { forge_permission: { read: "none" } } }));
    assert.equal(authz.forge_permission.read, "none");
  });

  it("maps trust.command_authors onto contributors who may only review and fix", () => {
    const { authz } = widgets(
      withDefaults({ trust: { maintainers: ["1001"], command_authors: ["1002"] } }),
    );
    assert.deepEqual(authz.roles.contributor.users, [{ id: "1002" }]);
    assert.equal(authz.permissions["command.fix"], "contributor");
    assert.equal(authz.permissions["command.review"], "contributor");
    assert.equal(authz.permissions["opt-in"], "maintainer");
    assertIssue(
      withDefaults({
        trust: { maintainers: ["1001"], command_authors: ["1002"] },
        authz: { forge_permission: { enabled: true } },
      }),
      "defaults.trust.command_authors",
      /shorthand/u,
    );
  });

  it("merges explicit roles with the shorthand and accepts a team as the only maintainer source", () => {
    const merged = widgets(
      withDefaults({
        authz: { roles: { maintainer: { users: ["1003", { id: "1001", login: "renamed" }] } } },
      }),
    );
    assert.deepEqual(merged.authz.roles.maintainer.users, [
      { id: "1001", login: "alice" },
      { id: "1003" },
    ]);
    const teamOnly = widgets(
      withDefaults({ trust: {}, authz: { roles: { maintainer: { teams: ["widget-owners"] } } } }),
    );
    assert.deepEqual(teamOnly.trust.maintainers, []);
    assertIssue(withDefaults({ trust: {} }), "defaults.trust.maintainers", /required/u);
  });

  it("takes stable account ids and refuses a bare login, saying how to find the id", () => {
    for (const [section, path] of [
      [{ trust: { maintainers: ["alice"] } }, "defaults.trust.maintainers[0]"],
      [
        { authz: { roles: { operator: { users: ["alice"] } } } },
        "defaults.authz.roles.operator.users[0]",
      ],
      [{ authz: { blocked: [{ login: "mallory" }] } }, "defaults.authz.blocked[0].id"],
      [{ authz: { blocked: [1005] } }, "defaults.authz.blocked[0]"],
    ] as const) {
      assertIssue(
        withDefaults(section),
        path,
        /stable id .* not a login.*docs\/authorization\.md/u,
      );
    }
    const { authz } = widgets(
      withDefaults({
        authz: {
          blocked: [
            "{0f8fad5b-d9cb-469f-a165-70867728950e}",
            "0f8fad5b-d9cb-469f-a165-70867728950e",
          ],
        },
      }),
    );
    assert.equal(authz.blocked.length, 2, "ids compare exactly; nothing is normalised");
    const base = minimal();
    const forges = base["forges"] as Record<string, Raw>;
    assertIssue(
      { ...base, forges: { main: { ...forges["main"], foreign_bots: ["deps-bot[bot]"] } } },
      "forges.main.foreign_bots[0]",
      /not a login/u,
    );
    assertIssue(
      { ...base, forges: { main: { ...forges["main"], bot_id: "hail-bot" } } },
      "forges.main.bot_id",
      /not a login/u,
    );
    // The bot's account id is required: a login alone cannot identify the bot.
    const withoutId = Object.fromEntries(
      Object.entries(forges["main"] ?? {}).filter(([key]) => key !== "bot_id"),
    );
    assertIssue(
      { ...base, forges: { main: { ...withoutId, bot_login: "hail-bot[bot]" } } },
      "forges.main.bot_id",
      /./u,
    );
  });

  it("reserves a configured ceiling for a run without a price estimate", () => {
    assert.equal(parseConfig(minimal()).budgets.unpriced_reservation_usd, 5);
    assertIssue(
      minimal({ budgets: { unpriced_reservation_usd: 0 } }),
      "budgets.unpriced_reservation_usd",
      /./u,
    );
  });

  it("never lets configuration lower a guarded action below maintainer", () => {
    assertIssue(
      withDefaults({ authz: { permissions: { "approve-merge": "contributor" } } }),
      "defaults.authz.permissions.approve-merge",
      /below maintainer/u,
    );
    assertIssue(
      withDefaults({ authz: { permissions: { "opt-in": "none" } } }),
      "defaults.authz.permissions.opt-in",
      /./u,
    );
    assertIssue(
      withDefaults({ authz: { permissions: { deploy: "operator" } } }),
      "defaults.authz.permissions.deploy",
      /./u,
    );
  });
});

describe("modes, routing and coexistence", () => {
  const two = (patch: Raw): Raw =>
    minimal({ repos: { "octo-org/widgets": {}, "octo-org/gadgets": {} }, ...patch });

  it("resolves mode from mode or the enabled shorthand", () => {
    const unset = widgets(minimal({ repos: { "octo-org/widgets": {} } }));
    assert.deepEqual([unset.mode, unset.enabled], ["shadow", true]);
    const live = widgets(minimal({ repos: { "octo-org/widgets": { mode: "live" } } }));
    assert.equal(live.mode, "live");
    const shadow = widgets(minimal({ repos: { "octo-org/widgets": { mode: "shadow" } } }));
    assert.deepEqual([shadow.mode, shadow.enabled], ["shadow", true]);
    const off = widgets(minimal({ repos: { "octo-org/widgets": { enabled: false } } }));
    assert.deepEqual([off.mode, off.enabled], ["off", false]);
    assertIssue(
      minimal({ repos: { "octo-org/widgets": { enabled: false, mode: "live" } } }),
      'repos["octo-org/widgets"].mode',
      /contradicts/u,
    );
  });

  it("drops events for repositories that are unlisted, not owned or off", () => {
    const config = parseConfig(
      two({
        routing: { owned_repos: ["Octo-Org/Widgets"] },
        repos: { "octo-org/widgets": { mode: "shadow" }, "octo-org/gadgets": {} },
      }),
    );
    assert.equal(routeRepo(config, "octo-org/widgets"), "shadow");
    assert.equal(routeRepo(config, "octo-org/gadgets"), "drop");
    assert.equal(routeRepo(config, "octo-org/unknown"), "drop");
    assert.equal(routeRepo(parseConfig(two({})), "octo-org/gadgets"), "shadow");
    assertIssue(
      two({ routing: { owned_repos: ["octo-org/sprockets"] } }),
      "routing.owned_repos[0]",
      /not listed under repos/u,
    );
  });

  it("has configurable foreign bots, marker prefix, command words and the emulated head guard", () => {
    const base = minimal();
    const forges = base["forges"] as Record<string, Raw>;
    const raw = {
      ...withDefaults({
        markers: { prefix: "octobot", read_prefixes: ["oldbot"] },
        commands: { retry: "octo:again" },
      }),
      forges: {
        main: {
          ...forges["main"],
          foreign_bots: [{ id: "4242", login: "deps-bot[bot]" }],
          bot_id: "4000",
        },
      },
    };
    const config = parseConfig(raw);
    const repo = widgets(raw);
    assert.deepEqual(config.forges["main"]?.foreign_bots, [{ id: "4242", login: "deps-bot[bot]" }]);
    assert.deepEqual(repo.markers, { prefix: "octobot", read_prefixes: ["oldbot"] });
    assert.equal(repo.commands.retry, "octo:again");
    assert.equal(repo.commands.approve, "bot:approve");
    assert.equal(repo.merge.allow_emulated_head_guard, false);
    assertIssue(
      withDefaults({ commands: { retry: "bot:fix" } }),
      "defaults.commands.retry",
      /same tag/u,
    );
  });
});
