import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { buildChildEnv, jobDirsUnder } from "../../../src/runners/process/envPolicy.js";
import type { ChildEnvPlan, RunnerAuth } from "../../../src/runners/types.js";

const dirs = jobDirsUnder(path.join("scratch", "run-1"));
const NO_PLAN: ChildEnvPlan = { inherit: [], set: {}, strip: [] };
const hostEnv = {
  PATH: "/usr/bin",
  LANG: "C.UTF-8",
  HOME: "/home/operator",
  TMPDIR: "/var/tmp",
  WIDGET_API_KEY: "widget-key-value",
  WIDGET_HOME: "/home/operator/.widget",
  WIDGET_BASE_URL: "http://localhost:8080/v1",
  GH_TOKEN: "host-forge-credential",
  GITLAB_TOKEN: "host-forge-credential",
  HAIL_WEBHOOK_SECRET: "host-secret",
  DATABASE_URL: "postgres://localhost/hail",
  DEPLOY_PASSWORD: "host-secret",
  SOME_UNRELATED: "value",
};

function build(plan: Partial<ChildEnvPlan>, auth: RunnerAuth, platform: NodeJS.Platform = "linux") {
  return buildChildEnv({ plan: { ...NO_PLAN, ...plan }, auth, hostEnv, platform, dirs });
}

describe("buildChildEnv", () => {
  it("is an allowlist: unnamed host variables never reach the child", () => {
    const { env } = build({}, { mode: "api-key" });
    assert.equal(env["PATH"], "/usr/bin");
    assert.equal(env["LANG"], "C.UTF-8");
    for (const name of ["SOME_UNRELATED", "WIDGET_API_KEY", "WIDGET_HOME", "DEPLOY_PASSWORD"]) {
      assert.equal(env[name], undefined, name);
    }
  });

  it("never passes a code-host credential or a host secret, even when the plan asks", () => {
    const names = ["GH_TOKEN", "GITLAB_TOKEN", "HAIL_WEBHOOK_SECRET", "DATABASE_URL"];
    const { env, refused } = build(
      { inherit: names, set: { GITHUB_TOKEN: "from-plan", HAIL_CONFIG: "from-plan" } },
      { mode: "api-key", passthroughEnv: names },
    );
    for (const name of [...names, "GITHUB_TOKEN", "HAIL_CONFIG"]) {
      assert.equal(env[name], undefined, name);
      assert.ok(refused.includes(name), `${name} is reported as refused`);
    }
    assert.ok(!JSON.stringify(refused).includes("host-"), "names only, never values");
  });

  it("passes the runner's own key in api-key mode and nothing else credential-shaped", () => {
    const auth: RunnerAuth = { mode: "api-key", apiKeyEnv: ["WIDGET_API_KEY"] };
    const { env, refused } = build({ inherit: ["DEPLOY_PASSWORD", "WIDGET_BASE_URL"] }, auth);
    assert.equal(env["WIDGET_API_KEY"], "widget-key-value");
    assert.equal(env["WIDGET_BASE_URL"], "http://localhost:8080/v1");
    assert.equal(env["DEPLOY_PASSWORD"], undefined);
    assert.deepEqual(refused, ["DEPLOY_PASSWORD"]);
  });

  it("strips the API key in subscription mode and passes the config home through", () => {
    const auth: RunnerAuth = {
      mode: "subscription",
      apiKeyEnv: ["WIDGET_API_KEY"],
      configHomeEnv: "WIDGET_HOME",
    };
    const { env } = build({ inherit: ["WIDGET_API_KEY"], set: { WIDGET_API_KEY: "sneaky" } }, auth);
    assert.equal(env["WIDGET_API_KEY"], undefined);
    assert.equal(env["WIDGET_HOME"], "/home/operator/.widget");
  });

  it("lets strip win over inherit and set", () => {
    const { env } = build(
      { inherit: ["LANG", "WIDGET_BASE_URL"], set: { MODE: "x" }, strip: ["LANG", "MODE"] },
      { mode: "api-key" },
    );
    assert.equal(env["LANG"], undefined);
    assert.equal(env["MODE"], undefined);
    assert.equal(env["WIDGET_BASE_URL"], "http://localhost:8080/v1");
  });

  it("refuses an inherited value that is itself shaped like a secret", () => {
    const result = buildChildEnv({
      plan: { ...NO_PLAN, inherit: ["UPSTREAM"] },
      auth: { mode: "api-key" },
      // Assembled at run time so no credential-shaped literal sits in the repository.
      hostEnv: { UPSTREAM: ["https://alice:", "hunter2hunter2", "@proxy.example.com"].join("") },
      platform: "linux",
      dirs,
    });
    assert.equal(result.env["UPSTREAM"], undefined);
    assert.deepEqual(result.refused, ["UPSTREAM"]);
  });

  it("points home, temporary and cache variables at the per-job directories", () => {
    const { env } = build({}, { mode: "api-key" });
    assert.equal(env["HOME"], dirs.home);
    assert.equal(env["TMPDIR"], dirs.tmp);
    assert.equal(env["TMP"], dirs.tmp);
    assert.equal(env["TEMP"], dirs.tmp);
    assert.equal(env["XDG_CACHE_HOME"], dirs.cache);
    assert.ok(env["npm_config_cache"]?.startsWith(dirs.cache));
    assert.ok(env["XDG_CONFIG_HOME"]?.startsWith(dirs.home));

    const windows = build({}, { mode: "api-key" }, "win32");
    assert.equal(windows.env["USERPROFILE"], dirs.home);
    assert.ok(windows.env["LOCALAPPDATA"]?.startsWith(dirs.home));
    assert.ok(windows.env["APPDATA"]?.startsWith(dirs.home));
  });

  it("lets an adapter keep the real home by naming it", () => {
    assert.equal(
      build({ inherit: ["HOME"] }, { mode: "subscription" }).env["HOME"],
      "/home/operator",
    );
    assert.equal(
      build({ set: { HOME: "/elsewhere" } }, { mode: "subscription" }).env["HOME"],
      "/elsewhere",
    );
  });

  it("keeps a credential prompt from blocking and applies the host's own values last", () => {
    const result = buildChildEnv({
      plan: { ...NO_PLAN, set: { GIT_TERMINAL_PROMPT: "1" }, strip: ["HAIL_RESULT_FILE"] },
      auth: { mode: "api-key" },
      hostEnv,
      platform: "linux",
      dirs,
      hostSet: { HAIL_RESULT_FILE: "result.txt" },
    });
    assert.equal(result.env["GCM_INTERACTIVE"], "never");
    assert.equal(result.env["HAIL_RESULT_FILE"], "result.txt");
  });

  it("matches names without regard to case on Windows, and exactly elsewhere", () => {
    const host = { Path: "C:\\tools", gh_token: "host-forge-credential", Widget_Api_Key: "k" };
    const input = {
      plan: { ...NO_PLAN, inherit: ["GH_TOKEN", "gh_token"] },
      auth: { mode: "api-key", apiKeyEnv: ["WIDGET_API_KEY"] } as const,
      hostEnv: host,
      dirs,
    };
    const windows = buildChildEnv({ ...input, platform: "win32" });
    assert.equal(windows.env["Path"], "C:\\tools");
    assert.equal(windows.env["Widget_Api_Key"], "k");
    assert.equal(windows.env["gh_token"], undefined);
    const linux = buildChildEnv({ ...input, platform: "linux" });
    assert.equal(linux.env["gh_token"], undefined, "a forbidden name is forbidden in any case");
    assert.equal(linux.env["Widget_Api_Key"], undefined);
  });
});
