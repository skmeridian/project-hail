import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  CLAUDE_CODE_GIT_ALLOW,
  CLAUDE_CODE_GIT_DENY,
  CLAUDE_CODE_GIT_DIR_DENY,
} from "../../../src/runners/adapters/claudeCode.js";
import { BUNDLED_ADAPTERS, bundledAdapterNames } from "../../../src/runners/adapters/index.js";
import { assign } from "../../../src/runners/assignment.js";
import { buildChildEnv, jobDirsUnder } from "../../../src/runners/process/envPolicy.js";
import { gitSafetyFilesUnder } from "../../../src/runners/process/gitSafety.js";
import { createCliRunner } from "../../../src/runners/spec/runner.js";
import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import type { RunnerAuth } from "../../../src/runners/types.js";
import { bundled, exit, request, withKey } from "./support.js";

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
  /** How a rule matches, as the CLI documents it: the text is literal and `*` stands for any text. */
  const matches = (rule: string, command: string): boolean => {
    const body = /^Bash\((.*)\)$/u.exec(rule)?.[1] ?? "";
    const source = body
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join(".*");
    return new RegExp(`^${source}$`, "su").test(command);
  };
  const allowed = (command: string): boolean =>
    CLAUDE_CODE_GIT_ALLOW.some((rule) => matches(rule, command)) &&
    !CLAUDE_CODE_GIT_DENY.some((rule) => matches(rule, command));

  it("allows only named subcommands: no rule covers `git` with anything after it", () => {
    for (const rule of CLAUDE_CODE_GIT_ALLOW) {
      assert.match(
        rule,
        /^Bash\(git (?:status|add|rm|mv|commit|(?:diff|log|show) --no-ext-diff --no-textconv)(?: \*)?\)$/u,
        rule,
      );
    }
    assert.ok(!CLAUDE_CODE_GIT_ALLOW.includes("Bash(git *)"));
    for (const command of [
      "git status",
      "git diff --no-ext-diff --no-textconv",
      "git diff --no-ext-diff --no-textconv --stat",
      "git log --no-ext-diff --no-textconv -p -3",
      "git show --no-ext-diff --no-textconv HEAD",
      "git add src/widget.ts",
      "git commit -m fix",
    ]) {
      assert.equal(allowed(command), true, command);
    }
  });

  it("lets diff, log and show neither start a program nor write a file", () => {
    for (const subcommand of ["diff", "log", "show"]) {
      for (const command of [
        // Without the required prefix an external diff driver or a text-conversion filter may run.
        `git ${subcommand}`,
        `git ${subcommand} --stat`,
        `git ${subcommand} HEAD~1`,
        `git ${subcommand} --no-ext-diff`,
        `git ${subcommand} --no-textconv --no-ext-diff`,
        // A later option that undoes the prefix.
        `git ${subcommand} --no-ext-diff --no-textconv --ext-diff`,
        `git ${subcommand} --no-ext-diff --no-textconv --textconv HEAD`,
        // Writing the output anywhere on the host.
        `git ${subcommand} --no-ext-diff --no-textconv --output=/tmp/x`,
        `git ${subcommand} --no-ext-diff --no-textconv --output ../outside`,
        `git ${subcommand} --no-ext-diff --no-textconv -p --output=x HEAD`,
      ]) {
        assert.equal(allowed(command), false, command);
      }
    }
    for (const rule of [
      "Bash(git diff *--output*)",
      "Bash(git log *--ext-diff*)",
      "Bash(git show *--textconv*)",
    ]) {
      assert.ok(CLAUDE_CODE_GIT_DENY.includes(rule), rule);
    }
  });

  it("denies the file tools everything named .git or under it, at any depth", () => {
    /** A gitignore-style path pattern, as the vendor documents it for file-tool rules. */
    const pathMatches = (rule: string, tool: string, file: string): boolean => {
      const body = new RegExp(`^${tool}\\((.*)\\)$`, "u").exec(rule)?.[1];
      if (body === undefined) return false;
      const source = body
        .split("/")
        .map((part) => (part === "**" ? "<any>" : part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")))
        .join("/")
        .replace(/^<any>\//u, "(?:.*/)?")
        .replace(/\/<any>$/u, "/.*");
      return new RegExp(`^${source}$`, "u").test(file);
    };
    const denied = (tool: string, file: string): boolean =>
      CLAUDE_CODE_GIT_DIR_DENY.some((rule) => pathMatches(rule, tool, file));
    for (const tool of ["Edit", "Write"]) {
      for (const file of [
        ".git",
        ".git/config",
        ".git/hooks/pre-commit",
        ".git/info/attributes",
        "vendor/lib/.git",
        "vendor/lib/.git/config",
        "a/b/.git/hooks/post-checkout",
      ]) {
        assert.equal(denied(tool, file), true, `${tool} ${file}`);
      }
      for (const file of [
        "src/widget.ts",
        ".gitignore",
        ".github/workflows/ci.yml",
        "docs/git/x",
      ]) {
        assert.equal(denied(tool, file), false, `${tool} ${file}`);
      }
    }
    // No rule is wider than a path under .git: the profile stays usable.
    for (const rule of CLAUDE_CODE_GIT_DIR_DENY) {
      assert.match(rule, /^(?:Edit|Write)\((?:\*\*\/)?\.git(?:\/\*\*)?\)$/u, rule);
    }
  });

  it("requires no -c option of the allowed git rules and keeps the blanket deny of -c", () => {
    // Requiring `-c core.fsmonitor=false …` would mean dropping this deny rule; see the adapter's note.
    assert.ok(CLAUDE_CODE_GIT_DENY.includes("Bash(git -c *)"));
    assert.ok(CLAUDE_CODE_GIT_ALLOW.every((rule) => !rule.includes(" -c ")));
    assert.equal(allowed("git -c core.fsmonitor=false -c core.hooksPath=/dev/null status"), false);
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

/** One line per adapter that its rules must recognise at the start of a line, and only there. */
const SAMPLES: Record<string, string[]> = {
  "claude-code": [
    "You've hit your usage limit.",
    "Not logged in.",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"x"}}',
    '529 {"type":"error","error":{"type":"overloaded_error"}}',
    "error: unknown option '--restricted'",
  ],
  codex: [
    "ERROR: You've hit your usage limit.",
    'unexpected status 429 Too Many Requests: {"error":{"code":"insufficient_quota"}}',
    "stream disconnected before completion",
    "error: unexpected argument '--no-subagents' found",
  ],
  gemini: ["API key not valid.", "status: RESOURCE_EXHAUSTED"],
  opencode: ["Request failed with status code 401", "Insufficient credits for this request."],
  aider: ["litellm.AuthenticationError: the key was rejected"],
};

describe("bundled adapters: the sign-in token", () => {
  const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
  const dirs = jobDirsUnder("scratch");
  const identity = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };
  const childOf = (name: string, auth: RunnerAuth): Readonly<Record<string, string>> =>
    buildChildEnv({
      plan: bundled(name).plan(request({ auth })).env,
      auth,
      hostEnv: { [TOKEN]: "invented-sign-in" },
      platform: "linux",
      dirs,
      gitSafety: gitSafetyFilesUnder("host-only", identity),
    }).env;

  it("reaches claude-code in subscription mode only", () => {
    assert.equal(childOf("claude-code", { mode: "subscription" })[TOKEN], "invented-sign-in");
    assert.equal(childOf("claude-code", withKey("ANTHROPIC_API_KEY"))[TOKEN], undefined);
  });

  it("reaches no other adapter, not even one that is told to pass it through", () => {
    for (const name of bundledAdapterNames().filter((other) => other !== "claude-code")) {
      const env = childOf(name, { mode: "subscription", passthroughEnv: [TOKEN] });
      assert.equal(env[TOKEN], undefined, name);
    }
  });
});

describe("bundled adapters: failure rules cannot pause a healthy runner", () => {
  const BREAKER = ["usage-exhausted", "auth", "outdated"];
  for (const name of bundledAdapterNames()) {
    const spec = parseAdapterSpec(BUNDLED_ADAPTERS[name]);

    it(`${name}: every pattern is anchored to the start of a line`, () => {
      assert.ok(spec.failures.length > 0);
      for (const rule of spec.failures) {
        assert.ok(rule.pattern.startsWith("^"), rule.pattern);
        // No free-length prefix before the phrase: only the fixed timestamp and level shapes.
        assert.ok(!/^\^\[\^/u.test(rule.pattern), rule.pattern);
        // The CLI's own line matches; the same line after any other text does not.
        const re = new RegExp(rule.pattern, "imu");
        for (const lead of ["note: ", "> ", "the log says ", "- ", '"', "x"]) {
          for (const sample of SAMPLES[name] ?? []) {
            assert.equal(re.test(`${lead}${sample}`), false, `${lead}${sample}`);
          }
        }
      }
      const patterns = spec.failures.map((rule) => new RegExp(rule.pattern, "imu"));
      for (const sample of SAMPLES[name] ?? []) {
        assert.ok(
          patterns.some((re) => re.test(sample)),
          sample,
        );
      }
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

  it("only aider and opencode read files of the repository as their own, in both modes", () => {
    for (const name of bundledAdapterNames()) {
      assert.deepEqual(
        bundled(name).requiresTrustedRepoConfig,
        name === "aider" || name === "opencode" ? ["subscription", "api-key"] : undefined,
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
      "--disallowedTools",
      ...CLAUDE_CODE_GIT_DIR_DENY,
    ]);
    assert.deepEqual(read.env.inherit, ["CLAUDE_CONFIG_DIR"]);
    assert.equal(read.env.tokenEnv, "CLAUDE_CODE_OAUTH_TOKEN");
    const write = runner.plan(
      request({ profile: "workspace-write", auth: withKey("ANTHROPIC_API_KEY") }),
    );
    assert.ok(write.args.includes("--bare"));
    assert.ok(!write.args.includes("--safe-mode"));
    const allowAt = write.args.indexOf("--allowedTools");
    const denyAt = write.args.indexOf("--disallowedTools");
    // One permission rule per argument, the allow list ended by the next option.
    assert.deepEqual(write.args.slice(allowAt + 1, denyAt), CLAUDE_CODE_GIT_ALLOW);
    assert.deepEqual(write.args.slice(denyAt + 1), [
      ...CLAUDE_CODE_GIT_DENY,
      ...CLAUDE_CODE_GIT_DIR_DENY,
    ]);
    assert.ok(write.args.includes("--restricted"));
    assert.deepEqual(write.env.set, { CLAUDE_CONFIG_DIR: join("scratch", "home") });
    // The write profile's rules were never observed in a session, so it claims nothing.
    assert.deepEqual(runner.profiles, {
      "read-only": "tool-policy",
      "workspace-write": "prompt-only",
    });
  });

  it("claude-code: an operator who verified the rules can raise the write profile, and only then", () => {
    const fix = {
      assignment: {
        role: "fix",
        profile: "workspace-write" as const,
        runners: ["fixer"],
        failover: [],
        minEnforcement: "tool-policy" as const,
      },
      turns: [],
      breakers: [],
    };
    const asShipped = createCliRunner(BUNDLED_ADAPTERS["claude-code"], { id: "fixer" });
    const refused = assign({
      ...fix,
      enforcement: { fixer: asShipped.profiles["workspace-write"] },
    });
    assert.equal(refused.kind, "halt");
    const verified = createCliRunner(BUNDLED_ADAPTERS["claude-code"], {
      id: "fixer",
      enforcement: { "workspace-write": "tool-policy" },
    });
    assert.deepEqual(
      assign({ ...fix, enforcement: { fixer: verified.profiles["workspace-write"] } }),
      { kind: "run", runnerId: "fixer", turnOf: "fixer" },
    );
  });

  it("claude-code: --restricted is an option, on by default, that a runner can turn off", () => {
    for (const profile of ["read-only", "workspace-write"] as const) {
      assert.ok(bundled("claude-code").plan(request({ profile })).args.includes("--restricted"));
      const without = createCliRunner(BUNDLED_ADAPTERS["claude-code"], {
        id: "older-cli",
        options: { restricted: false },
      });
      const args = without.plan(request({ profile })).args;
      assert.ok(!args.includes("--restricted"));
      assert.ok(args.every((arg) => !arg.includes("{option")));
    }
  });

  it("claude-code: a CLI that does not know --restricted is outdated, not an ordinary failure", () => {
    const runner = bundled("claude-code");
    const base = {
      exitCode: 1,
      stdout: "",
      durationMs: 5,
      timedOut: false,
      idleKilled: false,
      postFinalKilled: false,
      readFile: () => null,
    };
    for (const stderr of ["error: unknown option '--restricted'", "Unknown option --restricted"]) {
      assert.equal(runner.classify({ ...base, stderr }).class, "outdated", stderr);
    }
    // Another unknown flag is somebody's typing mistake, and a quoted mention is not the CLI's error.
    assert.deepEqual(runner.classify({ ...base, stderr: "error: unknown option '--frobnicate'" }), {
      class: "failed",
    });
    assert.deepEqual(
      runner.classify({ ...base, stderr: "the log says: error: unknown option '--restricted'" }),
      { class: "failed" },
    );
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
      "--ignore-rules",
      "--strict-config",
      "--config",
      'approval_policy="never"',
      "--config",
      "project_doc_max_bytes=0",
      "--config",
      "skills.include_instructions=false",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "hooks",
      "--disable",
      "image_generation",
      "--web-search",
      "disabled",
      "--no-subagents",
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
    assert.deepEqual(write.args.slice(write.args.indexOf("--sandbox")), [
      "--sandbox",
      "workspace-write",
      "--config",
      "sandbox_workspace_write.exclude_slash_tmp=true",
      "--config",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "--config",
      "sandbox_workspace_write.network_access=false",
      "--add-dir",
      "scratch",
      "--add-dir",
      "workspace/.git",
      "-",
    ]);
    assert.deepEqual(write.env.set, { CODEX_HOME: join("scratch", "home") });
    assert.deepEqual(write.env.strip, ["OPENAI_API_KEY"]);
    assert.deepEqual(runner.profiles, { "read-only": "sandboxed", "workspace-write": "sandboxed" });
  });

  it("codex: no profile lets a command the sandbox stopped run again outside it", () => {
    // Seen with version 0.180.0: without this setting `git commit` and `curl` were repeated unsandboxed.
    for (const profile of ["read-only", "workspace-write"] as const) {
      const { args } = bundled("codex").plan(request({ profile }));
      assert.equal(args[args.indexOf('approval_policy="never"') - 1], "--config", profile);
      assert.ok(!args.some((arg) => /bypass|full-access|full-auto|--trust/u.test(arg)), profile);
    }
  });

  it("codex: a CLI that does not know one of the flags is outdated, not an ordinary failure", () => {
    const stderr =
      "error: unexpected argument '--no-subagents' found\n\nUsage: codex exec [OPTIONS]";
    assert.equal(bundled("codex").classify(exit({ exitCode: 2, stderr })).class, "outdated");
    const other = "error: unexpected argument '--widget' found";
    assert.equal(bundled("codex").classify(exit({ exitCode: 2, stderr: other })).class, "failed");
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
    assert.deepEqual(write.args.slice(-4), [
      "--approval-mode",
      "default",
      "--policy",
      join("scratch", "gemini/edits.toml"),
    ]);
    assert.equal(runner.profiles["read-only"], "prompt-only");
  });

  // GEMINI_CLI_TRUST_WORKSPACE=true, or folder trust switched off without "false" here, would load
  // .gemini/settings.json of the checkout and run the hooks and tool servers a pull request put there.
  it("gemini: starts without a terminal and never trusts the checkout", () => {
    const runner = bundled("gemini");
    for (const profile of ["read-only", "workspace-write"] as const) {
      const signedIn = runner.plan(request({ profile }));
      assert.deepEqual(signedIn.env.set, { GEMINI_CLI_TRUST_WORKSPACE: "false" });
      const { env, files } = runner.plan(request({ profile, auth: withKey("GEMINI_API_KEY") }));
      assert.deepEqual(env.set, {
        GEMINI_CLI_TRUST_WORKSPACE: "false",
        GEMINI_CLI_HOME: join("scratch", "home"),
      });
      // Without this setting the CLI ends with "not running in a trusted directory".
      const settings = files?.find((file) => file.path === "home/.gemini/settings.json")?.content;
      assert.deepEqual(JSON.parse(settings ?? ""), {
        security: { folderTrust: { enabled: false } },
        advanced: { ignoreLocalEnv: true },
      });
    }
  });

  it("gemini: a refused start names the missing setting and pauses nothing", () => {
    const line = "\u001b[31mGemini CLI is not running in a trusted directory. To proceed, either";
    const verdict = bundled("gemini").classify(exit({ exitCode: 55, stderr: `dumb\r\n${line}` }));
    assert.equal(verdict.class, "failed");
    assert.match(verdict.detail ?? "", /security\.folderTrust\.enabled/u);
    assert.equal(verdict.advice, verdict.detail, "the notice may show it");
  });

  it("opencode: prompt as an attached file, per-user directories isolated in api-key mode", () => {
    const runner = bundled("opencode");
    // Without them the CLI loads instructions, tool servers and plugins a pull request can write.
    const off = {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    };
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
      ...off,
      XDG_CONFIG_HOME: join("scratch", "home/config"),
      XDG_DATA_HOME: join("scratch", "home/data"),
      XDG_STATE_HOME: join("scratch", "home/state"),
    });
    for (const profile of ["read-only", "workspace-write"] as const) {
      assert.deepEqual(runner.plan(request({ profile })).env.set, off);
    }
  });

  it("aider: one message from a file, history out of the workspace", () => {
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
    // aider does not start with a configuration file that holds nothing: it wants a mapping.
    const config = write.files?.find((file) => file.path === "aider/conf.yml")?.content;
    assert.equal(config, "{}\n");
  });
});
