import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  CLAUDE_CODE_GIT_ALLOW,
  CLAUDE_CODE_GIT_DENY,
} from "../../../src/runners/adapters/claudeCode.js";
import { BUNDLED_ADAPTERS, bundledAdapterNames } from "../../../src/runners/adapters/index.js";
import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import { bundled, request, withKey } from "./support.js";

describe("bundled adapters", () => {
  it("ships the vendor CLIs and the open agent CLIs", () => {
    assert.deepEqual(bundledAdapterNames(), [
      "claude-code",
      "codex",
      "gemini",
      "opencode",
      "aider",
    ]);
  });

  for (const name of bundledAdapterNames()) {
    describe(name, () => {
      const spec = parseAdapterSpec(BUNDLED_ADAPTERS[name]);
      const runner = bundled(name);

      it("offers both profiles and both auth modes", () => {
        assert.deepEqual(Object.keys(runner.profiles).sort(), ["read-only", "workspace-write"]);
        assert.deepEqual(runner.authModes, ["subscription", "api-key"]);
      });

      it("names no model: without one configured no model argument is passed", () => {
        assert.deepEqual(runner.defaults, {});
        const plan = runner.plan(request());
        assert.ok(!plan.args.includes("--model"));
        const withModel = runner.plan(request({ model: "example-model" }));
        const at = withModel.args.indexOf("--model");
        assert.equal(withModel.args[at + 1], "example-model");
      });

      it("never puts the prompt on the command line", () => {
        const prompt = "UNIQUE-PROMPT-TEXT --flag";
        for (const profile of ["read-only", "workspace-write"] as const) {
          const plan = runner.plan(request({ prompt, profile }));
          assert.ok(plan.args.every((arg) => !arg.includes("UNIQUE-PROMPT-TEXT")));
          const inFile = plan.files?.some((file) => file.content === prompt) ?? false;
          assert.ok(plan.stdin === prompt || inFile);
        }
      });

      it("subscription mode strips every API-key variable the CLI knows", () => {
        const env = runner.plan(request()).env;
        assert.ok(spec.auth.api_key_env.length > 0);
        assert.deepEqual(env.strip, spec.auth.api_key_env);
        for (const key of spec.auth.api_key_env) assert.ok(!env.inherit.includes(key));
        for (const key of Object.keys(env.set)) assert.ok(!spec.auth.api_key_env.includes(key));
      });

      it("api-key mode inherits only the named key and strips the others", () => {
        const key = spec.auth.api_key_env[0] ?? "";
        const env = runner.plan(request({ auth: withKey(key) })).env;
        assert.deepEqual(env.inherit, [key]);
        assert.deepEqual(env.strip, spec.auth.api_key_env.slice(1));
      });

      it("api-key mode with no key gives the child no credential (a local endpoint)", () => {
        const env = runner.plan(request({ auth: { mode: "api-key" } })).env;
        assert.deepEqual(env.inherit, []);
        assert.deepEqual(env.strip, spec.auth.api_key_env);
      });

      it("uses different arguments for the two profiles", () => {
        const read = runner.plan(request()).args;
        const write = runner.plan(request({ profile: "workspace-write" })).args;
        assert.notDeepEqual(read, write);
      });

      it("classifies an unrecognised failure as plain `failed`", () => {
        const verdict = runner.classify({
          exitCode: 1,
          stdout: "The widget count is off by one.",
          stderr: "something unexpected happened",
          durationMs: 5,
          timedOut: false,
          idleKilled: false,
          postFinalKilled: false,
          readFile: () => null,
        });
        assert.deepEqual(verdict, { class: "failed" });
      });
    });
  }
});

describe("claude-code workspace-write git policy", () => {
  /** How a `Bash(<prefix> *)` or exact `Bash(<command>)` rule matches, as the CLI documents it. */
  const matches = (rule: string, command: string): boolean => {
    const body = /^Bash\((.*)\)$/u.exec(rule)?.[1] ?? "";
    if (!body.endsWith("*")) return command === body;
    return command.startsWith(body.slice(0, -1));
  };
  const allowed = (command: string): boolean =>
    CLAUDE_CODE_GIT_ALLOW.some((rule) => matches(rule, command)) &&
    !CLAUDE_CODE_GIT_DENY.some((rule) => matches(rule, command));

  it("allows only named subcommands: no rule covers `git` with anything after it", () => {
    for (const rule of CLAUDE_CODE_GIT_ALLOW) {
      assert.match(rule, /^Bash\(git (?:status|diff|log|show|add|rm|mv|commit)(?: \*)?\)$/u, rule);
    }
    assert.ok(!CLAUDE_CODE_GIT_ALLOW.includes("Bash(git *)"));
    for (const command of [
      "git status",
      "git diff --stat",
      "git add src/widget.ts",
      "git commit -m fix",
    ]) {
      assert.equal(allowed(command), true, command);
    }
  });

  it("matches none of the known escapes", () => {
    for (const command of [
      "git -c alias.x=!id x",
      "git -c core.sshCommand=id fetch",
      "git -C . push",
      "git --exec-path=/tmp/x status",
      "git --git-dir=/tmp/x status",
      "git config core.hooksPath hooks",
      "git config --global alias.x !id",
      "git push",
      "git push origin main",
      "git x",
      "git fetch",
      "git remote add evil example.invalid",
      "git submodule update",
      "git commit-tree HEAD",
      "git addx",
      "id",
    ]) {
      assert.equal(allowed(command), false, command);
    }
  });

  it("denies each escape by its own rule too, so a wider allow rule elsewhere cannot re-open it", () => {
    for (const command of [
      "git -c alias.x=!id x",
      "git -C . push",
      "git --exec-path=/tmp/x status",
      "git config core.hooksPath hooks",
      "git push origin main",
    ]) {
      assert.ok(
        CLAUDE_CODE_GIT_DENY.some((rule) => matches(rule, command)),
        command,
      );
    }
  });
});

describe("bundled adapters: failure rules cannot pause a healthy runner", () => {
  const BREAKER = ["usage-exhausted", "auth", "outdated"];
  for (const name of bundledAdapterNames()) {
    const spec = parseAdapterSpec(BUNDLED_ADAPTERS[name]);

    it(`${name}: every pattern is anchored to the start of a line`, () => {
      assert.ok(spec.failures.length > 0);
      for (const rule of spec.failures) assert.ok(rule.pattern.startsWith("^"), rule.pattern);
    });

    it(`${name}: every rule that can open a breaker applies only to a self-exited process`, () => {
      for (const rule of spec.failures) {
        const classes = [rule.class, ...Object.values(rule.by_capture ?? {})];
        if (classes.some((value) => value !== undefined && BREAKER.includes(value))) {
          assert.equal(rule.self_exited_only, true, rule.pattern);
        }
      }
    });
  }

  it("only aider reads repository configuration, and only in subscription mode", () => {
    for (const name of bundledAdapterNames()) {
      assert.deepEqual(
        bundled(name).requiresTrustedRepoConfig,
        name === "aider" ? ["subscription"] : undefined,
        name,
      );
    }
  });
});

describe("bundled adapter launch plans", () => {
  it("claude-code: print mode, isolated tool servers, tool policy per profile", () => {
    const runner = bundled("claude-code");
    const read = runner.plan(request({ model: "example-model", effort: "high" }));
    assert.equal(read.command, "claude");
    assert.equal(read.stdin, "Review the quoted diff.");
    assert.deepEqual(read.args, [
      "--print",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--permission-prompts",
      "none",
      "--restricted",
      "--model",
      "example-model",
      "--effort",
      "high",
      "--safe-mode",
      "--tools",
      "Read,Grep,Glob",
    ]);
    assert.deepEqual(read.env.inherit, ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);
    const write = runner.plan(
      request({ profile: "workspace-write", auth: withKey("ANTHROPIC_API_KEY") }),
    );
    assert.ok(write.args.includes("--bare"));
    assert.ok(!write.args.includes("--safe-mode"));
    const allowAt = write.args.indexOf("--allowedTools");
    const denyAt = write.args.indexOf("--disallowedTools");
    // One permission rule per argument, the allow list ended by the next option.
    assert.deepEqual(write.args.slice(allowAt + 1, denyAt), CLAUDE_CODE_GIT_ALLOW);
    assert.deepEqual(write.args.slice(denyAt + 1), CLAUDE_CODE_GIT_DENY);
    assert.ok(write.args.includes("--restricted"));
    assert.deepEqual(write.env.set, { CLAUDE_CONFIG_DIR: join("scratch", "home") });
    assert.deepEqual(runner.profiles, {
      "read-only": "tool-policy",
      "workspace-write": "tool-policy",
    });
  });

  it("codex: exec mode, sandbox per profile, prompt on stdin", () => {
    const runner = bundled("codex");
    const plan = runner.plan(request({ effort: "max" }));
    assert.deepEqual(plan.args, [
      "exec",
      "--json",
      "--color",
      "never",
      "--ephemeral",
      "--ignore-user-config",
      "--cd",
      "workspace",
      "--output-last-message",
      join("scratch", "last-message.txt"),
      "--effort",
      "high",
      "--sandbox",
      "read-only",
      "-",
    ]);
    assert.equal(plan.stdin, "Review the quoted diff.");
    assert.deepEqual(plan.env.inherit, ["CODEX_HOME"]);
    const write = runner.plan(
      request({ profile: "workspace-write", auth: withKey("CODEX_API_KEY") }),
    );
    assert.deepEqual(write.args.slice(-3), ["--sandbox", "workspace-write", "-"]);
    assert.deepEqual(write.env.set, { CODEX_HOME: join("scratch", "home") });
    assert.deepEqual(write.env.strip, ["OPENAI_API_KEY"]);
    assert.deepEqual(runner.profiles, { "read-only": "sandboxed", "workspace-write": "sandboxed" });
  });

  it("gemini: headless stream output, approval mode per profile, unverified confinement", () => {
    const runner = bundled("gemini");
    const plan = runner.plan(request({ model: "example-model" }));
    assert.deepEqual(plan.args, [
      "--output-format",
      "stream-json",
      "--model",
      "example-model",
      "--approval-mode",
      "default",
    ]);
    const write = runner.plan(
      request({ profile: "workspace-write", auth: withKey("GEMINI_API_KEY") }),
    );
    assert.deepEqual(write.args.slice(-2), ["--approval-mode", "auto_edit"]);
    assert.deepEqual(write.env.set, { GEMINI_CLI_HOME: join("scratch", "home") });
    assert.equal(runner.profiles["read-only"], "prompt-only");
  });

  it("opencode: prompt as an attached file, per-user directories isolated in api-key mode", () => {
    const runner = bundled("opencode");
    const plan = runner.plan(request({ model: "local/example-model", auth: { mode: "api-key" } }));
    assert.equal(plan.args[0], "run");
    assert.deepEqual(plan.args.slice(2), [
      "--format",
      "json",
      "--model",
      "local/example-model",
      "--agent",
      "plan",
      "--file",
      join("scratch", "prompt.md"),
    ]);
    assert.deepEqual(plan.files, [{ path: "prompt.md", content: "Review the quoted diff." }]);
    assert.deepEqual(plan.env.set, {
      XDG_CONFIG_HOME: join("scratch", "home/config"),
      XDG_DATA_HOME: join("scratch", "home/data"),
      XDG_STATE_HOME: join("scratch", "home/state"),
    });
    assert.deepEqual(runner.plan(request()).env.set, {});
  });

  it("aider: one message from a file, history out of the workspace, repo config ignored with a key", () => {
    const runner = bundled("aider");
    const read = runner.plan(request());
    assert.deepEqual(read.args.slice(0, 2), ["--message-file", join("scratch", "prompt.md")]);
    assert.ok(read.args.includes(join("scratch", "aider/chat-history.md")));
    assert.deepEqual(read.args.slice(-4), ["--chat-mode", "ask", "--dry-run", "--no-auto-commits"]);
    assert.ok(!read.args.includes("--config"));
    const write = runner.plan(
      request({ profile: "workspace-write", effort: "max", auth: withKey("OPENAI_API_KEY") }),
    );
    assert.deepEqual(write.args.slice(-7), [
      "--reasoning-effort",
      "high",
      "--config",
      join("scratch", "aider/conf.yml"),
      "--env-file",
      join("scratch", "aider/empty.env"),
      "--auto-commits",
    ]);
  });
});
