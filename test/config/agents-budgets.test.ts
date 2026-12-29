import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../../src/config/parse.js";
import { assertIssue, minimal } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const helper = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
const inDefaults = (sections: Raw): Raw => {
  const base = minimal();
  return { ...base, defaults: { ...(base["defaults"] as Raw), ...sections } };
};

describe("agents", () => {
  it("accepts a direct agent for a local endpoint with no credential", () => {
    const local = {
      type: "direct",
      api: "openai-compatible",
      base_url: "http://localhost:8080/v1",
      model: "example-model",
      local: true,
    };
    const config = parseConfig(minimal({ agents: { helper, local } }));
    const agent = config.agents["local"];
    assert.ok(agent?.type === "direct");
    assert.deepEqual(agent.auth, { mode: "api-key" });
    assert.equal(agent.mode, "single-shot");
    assert.equal(agent.repair_turns, 1);
  });

  it("takes a program by name or full path, and refuses a relative one", () => {
    const withCommand = (command: string): Raw =>
      minimal({ agents: { helper: { ...helper, command } } });
    for (const command of ["agent", "/opt/agent", "C:\\tools\\agent.exe"]) {
      assert.ok(parseConfig(withCommand(command)));
    }
    for (const command of ["./agent", "tools/agent", "tools\\agent", "\\agent", "C:agent"]) {
      assertIssue(withCommand(command), "agents.helper.command", /not a relative one/u);
    }
  });

  it("accepts api-key mode by variable name for either family", () => {
    const keyed = {
      type: "direct",
      api: "anthropic-messages",
      model: "example-model",
      auth: { mode: "api-key", api_key_env: ["EXAMPLE_API_KEY"] },
    };
    const cli = { ...helper, auth: { mode: "api-key", api_key_env: ["EXAMPLE_API_KEY"] } };
    assert.ok(parseConfig(minimal({ agents: { helper: cli, keyed } })));
  });

  it("requires every CLI agent to state who is billed", () => {
    assertIssue(
      minimal({ agents: { helper: { type: "cli", adapter: "example-cli" } } }),
      "agents.helper.auth",
      /./u,
    );
    assertIssue(
      minimal({ agents: { helper: { ...helper, auth: { mode: "free" } } } }),
      "agents.helper.auth.mode",
      /./u,
    );
  });

  it("rejects combinations that cannot work", () => {
    const direct = { type: "direct", api: "openai-compatible", model: "example-model" };
    assertIssue(minimal({ agents: { helper, direct } }), "agents.direct.base_url", /required/u);
    assertIssue(
      minimal({
        agents: {
          helper,
          direct: { ...direct, base_url: "http://localhost:1/v1", auth: { mode: "subscription" } },
        },
      }),
      "agents.direct.auth.mode",
      /subscription is a CLI's signed-in session/u,
    );
    assertIssue(
      minimal({
        agents: {
          helper: { ...helper, auth: { mode: "subscription", api_key_env: ["EXAMPLE_API_KEY"] } },
        },
      }),
      "agents.helper.auth.api_key_env",
      /subscription/u,
    );
    assertIssue(
      minimal({
        agents: { helper: { ...helper, auth: { mode: "api-key", api_key_env: ["not a name"] } } },
      }),
      "agents.helper.auth.api_key_env[0]",
      /environment variable/u,
    );
  });

  it("requires staffed roles and keeps role profiles out of configuration", () => {
    assertIssue(
      inDefaults({ roles: { fix: { agents: ["helper"] } } }),
      "defaults.roles.review",
      /required while review is enabled/u,
    );
    assert.ok(
      parseConfig(
        inDefaults({ roles: { review: { agents: ["helper"] } }, fix: { enabled: false } }),
      ),
    );
    assertIssue(
      inDefaults({
        roles: {
          review: { agents: ["helper"], profile: "workspace-write" },
          fix: { agents: ["helper"] },
        },
      }),
      "defaults.roles.review.profile",
      /unknown key/u,
    );
    assertIssue(
      inDefaults({
        roles: { review: { agents: ["helper"], pinned: "other" }, fix: { agents: ["helper"] } },
      }),
      "defaults.roles.review.pinned",
      /one of the role's agents/u,
    );
  });
});

describe("budgets and exhaustion", () => {
  const limits = (...list: Raw[]): Raw => minimal({ budgets: { limits: list } });

  it("accepts limits across scopes, windows and units", () => {
    const config = parseConfig(
      limits(
        { scope: "thread", window: "per_pr", unit: "tokens", limit: 2_000_000 },
        { scope: "thread", window: "per_pr", unit: "rounds", limit: 6 },
        { scope: "run", window: "per_run", unit: "wall_clock", limit: "45m" },
        {
          scope: "runner",
          id: "helper",
          window: "rolling",
          hours: 5,
          unit: "agent_runs",
          limit: 40,
        },
        {
          scope: "repo",
          id: "octo-org/widgets",
          window: "per_day",
          unit: "cost_usd",
          limit: 25,
          soft_ratio: 0.5,
        },
        { scope: "global", window: "per_month", unit: "cost_usd", limit: 500 },
      ),
    );
    assert.equal(config.budgets.soft_ratio, 0.8);
    assert.equal(config.budgets.limits.length, 6);
  });

  it("refuses to forget usage that a budget still counts", () => {
    const kept = (usage: string, window: string, over: object = {}) => ({
      ...limits({ scope: "global", window, unit: "tokens", limit: 1, ...over }),
      retention: { usage },
    });
    const shorter = /shorter than the window of budgets\.limits\[0\]/u;
    assertIssue(kept("30d", "per_month"), "retention.usage", shorter);
    assertIssue(kept("23h", "per_day"), "retention.usage", shorter);
    assertIssue(kept("2d", "rolling", { hours: 49 }), "retention.usage", shorter);
    for (const good of [
      kept("31d", "per_month"),
      kept("1d", "per_day"),
      kept("2d", "rolling", { hours: 48 }),
      kept("1d", "per_pr", { scope: "thread" }),
    ]) {
      parseConfig(good);
    }
  });

  it("rejects limits that cannot be evaluated", () => {
    const at = "budgets.limits[0]";
    assertIssue(
      limits({ scope: "global", window: "rolling", unit: "tokens", limit: 1 }),
      `${at}.hours`,
      /rolling/u,
    );
    assertIssue(
      limits({ scope: "global", window: "per_day", unit: "wall_clock", limit: 60 }),
      `${at}.limit`,
      /duration/u,
    );
    assertIssue(
      limits({ scope: "global", window: "per_day", unit: "tokens", limit: "1h" }),
      `${at}.limit`,
      /duration/u,
    );
    assertIssue(
      limits({ scope: "global", window: "per_run", unit: "tokens", limit: 1 }),
      `${at}.window`,
      /per_run/u,
    );
    assertIssue(
      limits({ scope: "repo", window: "per_day", unit: "rounds", limit: 3 }),
      `${at}.unit`,
      /thread/u,
    );
    assertIssue(
      limits({ scope: "runner", id: "ghost", window: "per_day", unit: "tokens", limit: 1 }),
      `${at}.id`,
      /agent/u,
    );
    assertIssue(
      limits({ scope: "global", window: "per_day", unit: "tokens", limit: 0 }),
      `${at}.limit`,
      /./u,
    );
    assertIssue(
      limits({ scope: "global", window: "per_day", unit: "tokens", limit: 1, soft_ratio: 1.5 }),
      `${at}.soft_ratio`,
      /./u,
    );
  });

  it("defaults to failover then pause for providers and to a stop for a pull request", () => {
    const { exhaustion } = parseConfig(minimal());
    assert.deepEqual(exhaustion.provider, ["failover", { pause: { until: "reset" } }]);
    assert.deepEqual(exhaustion.thread, ["stop"]);
    assert.deepEqual(exhaustion.global, [{ pause: { until: "reset" } }]);
    assert.equal(exhaustion.preserve_work, true);
  });

  it("accepts every action form", () => {
    const provider = [
      { failover: ["helper"] },
      { downgrade: { effort: "low" } },
      { pause: { until: "2h" } },
    ];
    assert.deepEqual(
      parseConfig(minimal({ exhaustion: { provider } })).exhaustion.provider,
      provider,
    );
    assert.ok(parseConfig(minimal({ exhaustion: { runner: [{ pause: { until: "manual" } }] } })));
  });

  it("requires a policy to end in an action that always applies", () => {
    for (const thread of [
      [],
      ["failover"],
      [{ downgrade: { effort: "low" } }],
      ["stop", "failover"],
    ]) {
      assertIssue(minimal({ exhaustion: { thread } }), "exhaustion.thread", /./u);
    }
  });

  it("rejects malformed actions and unknown failover targets", () => {
    assertIssue(
      minimal({ exhaustion: { thread: [{ pause: { until: "later" } }] } }),
      "exhaustion.thread[0].pause.until",
      /reset/u,
    );
    assertIssue(
      minimal({ exhaustion: { thread: ["continue"] } }),
      "exhaustion.thread[0]",
      /must be failover, stop/u,
    );
    assertIssue(
      minimal({ exhaustion: { thread: [{ downgrade: {} }, "stop"] } }),
      "exhaustion.thread[0].downgrade",
      /model or effort/u,
    );
    assertIssue(
      minimal({ exhaustion: { provider: [{ failover: ["ghost"] }, "stop"] } }),
      "exhaustion.provider[0].failover[0]",
      /agent/u,
    );
  });
});

describe("workspace, cleanup and retention", () => {
  it("refuses the setting that is gone and names the one that does it", () => {
    assertIssue(
      minimal({ cleanup: { delete_merged_branches: true } }),
      "cleanup.delete_merged_branches",
      /merge\.delete_branch/u,
    );
  });

  it("is ephemeral with a disk budget by default", () => {
    const config = parseConfig(minimal());
    assert.deepEqual(config.workspace, {
      accept_detection_only: false,
      mode: "ephemeral",
      ttl: "24h",
      max_disk: "20GB",
      min_free_disk: "2GB",
      accept_windows_access: false,
      cache: { enabled: true, max_size: "5GB" },
    });
    assert.equal(config.cleanup.on_worker_start, true);
    assert.equal(config.retention.deliveries, "14d");
  });

  it("validates modes, lease timing and retention values", () => {
    assert.equal(
      parseConfig(minimal({ workspace: { mode: "per-thread", ttl: "6h" } })).workspace.mode,
      "per-thread",
    );
    assertIssue(minimal({ workspace: { mode: "forever" } }), "workspace.mode", /./u);
    assertIssue(minimal({ retention: { jobs: "never" } }), "retention.jobs", /duration/u);
    assertIssue(
      minimal({ jobs: { heartbeat: "5m", lease: "5m" } }),
      "jobs.heartbeat",
      /shorter than jobs.lease/u,
    );
  });
});

describe("settings that bound loops", () => {
  it("has a default for every brake", () => {
    const config = parseConfig(minimal());
    const repo = config.repos["octo-org/widgets"];
    assert.equal(repo?.review.full_every_rounds, 3);
    assert.equal(
      repo?.review.max_repeated_findings,
      undefined,
      "an older spelling without a default",
    );
    assert.equal(repo?.limits.no_progress.max_repeated_findings, 3);
    assert.equal(repo?.limits.review.max_rounds_per_pr.max, 10);
    assert.equal(repo?.roles.review?.allow_downgrade, undefined);
    assert.equal(config.jobs.max_deferrals, 200);
    assert.equal(config.cleanup.transcripts.max_file_size, "20MB");
    assert.equal(config.cleanup.transcripts.max_age, "3d");
    assert.deepEqual(config.forges["main"]?.foreign_bots, []);
    assertIssue(minimal({ jobs: { max_deferrals: 0 } }), "jobs.max_deferrals", /./u);
  });
});
