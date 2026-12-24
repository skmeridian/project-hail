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

  it("gives each metrics exporter its own options and rejects another's", () => {
    const metrics = (value: Raw): Raw => minimal({ observability: { metrics: value } });
    assert.deepEqual(parseConfig(metrics({ exporter: "statsd" })).observability.metrics, {
      exporter: "statsd",
      host: "127.0.0.1",
      port: 8125,
      dialect: "statsd",
      prefix: "hail",
    });
    assertIssue(
      metrics({ exporter: "prometheus", port: 9 }),
      "observability.metrics.port",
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
    assert.deepEqual(authz.roles.maintainer.users, ["alice"]);
    assert.deepEqual(authz.roles.contributor.users, []);
    assert.deepEqual(authz.permissions, DEFAULT_PERMISSIONS);
    assert.equal(authz.fork_policy, "ignore");
    assert.equal(authz.forge_permission.enabled, false);
    assert.deepEqual(authz.rate_limits.per_actor, { max: 10, window: "1h" });
    assert.deepEqual(trust.command_authors, ["alice"]);
    assert.deepEqual(buildPermissionMatrix(authz.permissions).problems, []);
  });

  it("maps trust.command_authors onto contributors who may only review and fix", () => {
    const { authz } = widgets(
      withDefaults({ trust: { maintainers: ["alice"], command_authors: ["bob"] } }),
    );
    assert.deepEqual(authz.roles.contributor.users, ["bob"]);
    assert.equal(authz.permissions["command.fix"], "contributor");
    assert.equal(authz.permissions["command.review"], "contributor");
    assert.equal(authz.permissions["opt-in"], "maintainer");
    assertIssue(
      withDefaults({
        trust: { maintainers: ["alice"], command_authors: ["bob"] },
        authz: { forge_permission: { enabled: true } },
      }),
      "defaults.trust.command_authors",
      /shorthand/u,
    );
  });

  it("merges explicit roles with the shorthand and accepts a team as the only maintainer source", () => {
    const merged = widgets(
      withDefaults({ authz: { roles: { maintainer: { users: ["carol"] } } } }),
    );
    assert.deepEqual(merged.authz.roles.maintainer.users, ["alice", "carol"]);
    const teamOnly = widgets(
      withDefaults({ trust: {}, authz: { roles: { maintainer: { teams: ["widget-owners"] } } } }),
    );
    assert.deepEqual(teamOnly.trust.maintainers, []);
    assertIssue(withDefaults({ trust: {} }), "defaults.trust.maintainers", /required/u);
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
    assert.equal(widgets(minimal()).mode, "live");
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
    assert.equal(routeRepo(parseConfig(two({})), "octo-org/gadgets"), "live");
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
      forges: { main: { ...forges["main"], foreign_bots: ["deps-bot[bot]"] } },
    };
    const config = parseConfig(raw);
    const repo = widgets(raw);
    assert.deepEqual(config.forges["main"]?.foreign_bots, ["deps-bot[bot]"]);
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
