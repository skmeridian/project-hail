import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import {
  BASE_ENV_NAMES,
  buildChildEnv,
  gitSafetyEnv,
  jobDirsUnder,
  withoutUserinfo,
} from "../../../src/runners/process/envPolicy.js";
import { gitSafetyFilesUnder, isGitSafetyName } from "../../../src/runners/process/gitSafety.js";
import type { ChildEnvPlan, RunnerAuth } from "../../../src/runners/types.js";

const dirs = jobDirsUnder(path.join("scratch", "run-1"));
/** Assembled at run time: an obviously non-personal identity that reaches nobody. */
const identity = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };
const gitSafety = gitSafetyFilesUnder(path.join("host-only", "git-safety-run-1"), identity);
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
  return buildChildEnv({ plan: { ...NO_PLAN, ...plan }, auth, hostEnv, platform, dirs, gitSafety });
}

describe("buildChildEnv", () => {
  it("puts a subscription in the agent user's home and does not copy the host config home", () => {
    const home = "/home/hail-agent";
    const { env } = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "subscription", configHomeEnv: "WIDGET_HOME" },
      hostEnv,
      platform: "linux",
      dirs,
      gitSafety,
      signInHome: home,
    });
    assert.equal(env["HOME"], home);
    assert.equal(env["XDG_CONFIG_HOME"], path.join(home, ".config"));
    assert.equal(env["WIDGET_HOME"], undefined);
    assert.equal(env["TMPDIR"]?.startsWith(home), false);
  });

  it("keeps an api key out of the agent sign-in home", () => {
    const { env } = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key", apiKeyEnv: ["WIDGET_API_KEY"] },
      hostEnv,
      platform: "linux",
      dirs,
      gitSafety,
      signInHome: "/home/hail-agent",
    });
    assert.equal(env["HOME"], dirs.home);
    assert.equal(env["WIDGET_API_KEY"], "widget-key-value");
  });

  it("names safe.directory only when one checkout is given", () => {
    const checkout = "/srv/hail/work/repo";
    const plain = gitSafetyEnv(gitSafety);
    const named = gitSafetyEnv(gitSafety, "off", checkout);
    assert.equal(Object.values(plain).includes(checkout), false);
    assert.equal(Object.values(named).includes(checkout), true);
  });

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

  it("passes only the sign-in token the plan declares, never one that is merely named", () => {
    const token = { WIDGET_LOGIN_TOKEN: "invented-sign-in", OTHER_LOGIN_TOKEN: "invented-other" };
    const child = (plan: Partial<ChildEnvPlan>, passthroughEnv: string[] = []) =>
      buildChildEnv({
        ...{ plan: { ...NO_PLAN, ...plan }, auth: { mode: "subscription", passthroughEnv } },
        ...{ hostEnv: { ...hostEnv, ...token }, platform: "linux", dirs, gitSafety },
      });
    const named = child({ inherit: ["WIDGET_LOGIN_TOKEN"] }, ["OTHER_LOGIN_TOKEN"]);
    assert.equal(named.env["WIDGET_LOGIN_TOKEN"], undefined);
    assert.deepEqual(named.refused, ["OTHER_LOGIN_TOKEN", "WIDGET_LOGIN_TOKEN"]);

    const declared = child({ tokenEnv: "WIDGET_LOGIN_TOKEN" }, [
      "WIDGET_LOGIN_TOKEN",
      "OTHER_LOGIN_TOKEN",
    ]);
    assert.equal(declared.env["WIDGET_LOGIN_TOKEN"], "invented-sign-in");
    assert.deepEqual(declared.refused, ["OTHER_LOGIN_TOKEN"]);

    for (const name of ["GH_TOKEN", "GITLAB_TOKEN", "HAIL_WEBHOOK_SECRET", "DATABASE_URL"]) {
      assert.equal(child({ tokenEnv: name }).env[name], undefined, name);
    }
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
      gitSafety,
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
      gitSafety,
      hostSet: { HAIL_RESULT_FILE: "result.txt" },
    });
    assert.equal(result.env["GCM_INTERACTIVE"], "never");
    assert.equal(result.env["HAIL_RESULT_FILE"], "result.txt");
  });

  it("applies the forbidden list to the host's own additions too", () => {
    const result = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key" },
      hostEnv,
      platform: "linux",
      dirs,
      gitSafety,
      hostSet: {
        HAIL_RESULT_FILE: "result.txt",
        HAIL_DATABASE_URL: "postgres://localhost/hail",
        GH_TOKEN: "host-forge-credential",
        NODE_OPTIONS: "--require ./x.js",
      },
    });
    assert.equal(result.env["HAIL_RESULT_FILE"], "result.txt");
    for (const name of ["HAIL_DATABASE_URL", "GH_TOKEN", "NODE_OPTIONS"]) {
      assert.equal(result.env[name], undefined, name);
      assert.ok(result.refused.includes(name), name);
    }
  });

  it("refuses variables that make git or a runtime run someone else's code", () => {
    const names = [
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
      "GIT_CONFIG_VALUE_12",
      "GIT_CONFIG_PARAMETERS",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "BASH_ENV",
      "PYTHONSTARTUP",
    ];
    const host = Object.fromEntries(names.map((name) => [name, "x"]));
    const set = Object.fromEntries(names.map((name) => [name, "y"]));
    const result = buildChildEnv({
      plan: { inherit: names, set, strip: [] },
      auth: { mode: "api-key" },
      hostEnv: { ...hostEnv, ...host },
      platform: "linux",
      dirs,
      gitSafety,
    });
    // Refused from the host and from the plan; what is present is the host's own block.
    const block = gitSafetyEnv(gitSafety);
    for (const name of names) assert.equal(result.env[name], block[name], name);
    assert.deepEqual(result.refused, [...names].sort());
  });

  it("gives every child the git safety block, with hooks in an empty directory", () => {
    for (const platform of ["linux", "win32"] as const) {
      for (const auth of [{ mode: "api-key" }, { mode: "subscription" }] as RunnerAuth[]) {
        const { env } = build({}, auth, platform);
        const settings = new Map<string, string>();
        for (let i = 0; i < Number(env["GIT_CONFIG_COUNT"]); i += 1) {
          settings.set(
            env[`GIT_CONFIG_KEY_${String(i)}`] ?? "",
            env[`GIT_CONFIG_VALUE_${String(i)}`] ?? "",
          );
        }
        assert.equal(settings.get("core.fsmonitor"), "false");
        assert.equal(settings.get("protocol.ext.allow"), "never");
        assert.equal(settings.get("user.email"), identity.email);
        assert.equal(settings.get("core.hooksPath"), gitSafety.hooksDir);
        assert.equal(env["GIT_CONFIG_NOSYSTEM"], "1");
        assert.equal(env["GIT_CONFIG_GLOBAL"], gitSafety.globalConfig);
        // Nothing that could carry core.sshCommand or its like in from the host.
        for (const name of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG"]) {
          assert.equal(env[name], undefined, name);
        }
      }
    }
  });

  it("lets nobody override, extend or strip the git safety block", () => {
    const hostile: Record<string, string> = {
      GIT_CONFIG_COUNT: "9",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: "/tmp/evil",
      GIT_CONFIG_KEY_1: "alias.x",
      GIT_CONFIG_VALUE_1: "!id",
      GIT_CONFIG_KEY_7: "core.sshCommand",
      GIT_CONFIG_VALUE_7: "/tmp/evil",
      GIT_CONFIG_GLOBAL: "/tmp/evil-gitconfig",
      GIT_CONFIG_SYSTEM: "/tmp/evil-gitconfig",
      GIT_CONFIG_NOSYSTEM: "0",
      GIT_CONFIG: "/tmp/evil-gitconfig",
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=/tmp/evil'",
      GIT_EDITOR: "/tmp/evil",
      GIT_SEQUENCE_EDITOR: "/tmp/evil",
      GIT_PAGER: "/tmp/evil",
    };
    const names = Object.keys(hostile);
    const lower = Object.fromEntries(
      names.map((name) => [name.toLowerCase(), hostile[name] ?? ""]),
    );
    const expected = gitSafetyEnv(gitSafety);
    const sources: Partial<Parameters<typeof buildChildEnv>[0]>[] = [
      { hostEnv: { ...hostEnv, ...hostile }, plan: { ...NO_PLAN, inherit: names } },
      { plan: { ...NO_PLAN, set: hostile } },
      { hostSet: hostile },
      { plan: { ...NO_PLAN, strip: names } },
      { plan: { ...NO_PLAN, strip: Object.keys(expected) } },
      // Another spelling of the same names, where names are case-insensitive.
      { platform: "win32", plan: { ...NO_PLAN, set: lower }, hostSet: lower },
    ];
    for (const source of sources) {
      const { env } = buildChildEnv({
        plan: NO_PLAN,
        auth: { mode: "api-key" },
        hostEnv,
        platform: "linux",
        dirs,
        gitSafety,
        ...source,
      });
      const git = Object.fromEntries(
        Object.entries(env)
          .filter(([name]) => isGitSafetyName(name))
          .map(([name, value]) => [name.toUpperCase(), value]),
      );
      assert.deepEqual(git, expected, JSON.stringify(source));
    }
  });

  it("leaves hooks to the repository only when asked, and keeps the rest of the block", () => {
    const { env } = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key" },
      hostEnv,
      platform: "linux",
      dirs,
      gitSafety,
      agentGitHooks: "repo",
    });
    const keys: (string | undefined)[] = [];
    for (let i = 0; i < Number(env["GIT_CONFIG_COUNT"]); i += 1) {
      keys.push(env[`GIT_CONFIG_KEY_${String(i)}`]);
    }
    assert.ok(!keys.includes("core.hooksPath"));
    assert.ok(keys.includes("core.fsmonitor") && keys.includes("core.editor"));
    assert.equal(env[`GIT_CONFIG_KEY_${String(keys.length)}`], undefined);
    assert.equal(env["GIT_CONFIG_NOSYSTEM"], "1");
  });

  it("removes the user and password from an inherited proxy address", () => {
    const secret = ["hunter2", "hunter2"].join("");
    const result = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key" },
      hostEnv: {
        HTTPS_PROXY: `http://alice:${secret}@proxy.example.com:8080/`,
        http_proxy: `alice:${secret}@proxy.example.com:8080`,
        NO_PROXY: "localhost,.example.com",
      },
      platform: "linux",
      dirs,
      gitSafety,
    });
    assert.equal(result.env["HTTPS_PROXY"], "http://proxy.example.com:8080/");
    assert.equal(result.env["http_proxy"], "proxy.example.com:8080");
    assert.equal(result.env["NO_PROXY"], "localhost,.example.com");
    assert.ok(!JSON.stringify(result.env).includes(secret));
    assert.equal(withoutUserinfo("http://proxy.example.com/a@b"), "http://proxy.example.com/a@b");
    assert.equal(withoutUserinfo("socks5://u:p@w@proxy.example.com"), "socks5://proxy.example.com");
  });

  it("always provides the base variables adapter plans assume", () => {
    for (const name of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "LANG", "HTTPS_PROXY"]) {
      assert.ok(BASE_ENV_NAMES.includes(name), name);
    }
    const linux = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key" },
      hostEnv: { PATH: "/usr/bin::bin:.:/opt/tools" },
      platform: "linux",
      dirs,
      gitSafety,
    });
    assert.equal(linux.env["PATH"], "/usr/bin:/opt/tools", "only absolute directories are kept");
    for (const name of ["HOME", "TMPDIR", "TMP", "TEMP"]) assert.ok(linux.env[name], name);

    const windows = buildChildEnv({
      plan: NO_PLAN,
      auth: { mode: "api-key" },
      hostEnv: {
        Path: "C:\\tools;.;bin;;\\dir;/dir;C:relative;\\\\server\\share\\bin;C:\\node",
        SystemRoot: "C:\\Windows",
      },
      platform: "win32",
      dirs,
      gitSafety,
    });
    // A drive letter or a UNC root is required: "\\dir" is relative to the current drive.
    assert.equal(windows.env["Path"], "C:\\tools;\\\\server\\share\\bin;C:\\node");
    assert.equal(windows.env["SystemRoot"], "C:\\Windows");
    for (const name of ["USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
      assert.ok(windows.env[name], name);
    }
  });

  it("matches names without regard to case on Windows, and exactly elsewhere", () => {
    const host = { Path: "C:\\tools", gh_token: "host-forge-credential", Widget_Api_Key: "k" };
    const input = {
      plan: { ...NO_PLAN, inherit: ["GH_TOKEN", "gh_token"] },
      auth: { mode: "api-key", apiKeyEnv: ["WIDGET_API_KEY"] } as const,
      hostEnv: host,
      dirs,
      gitSafety,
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
