import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../../src/config/parse.js";
import { parseSecretRef, tryParseSize } from "../../src/config/schema/primitives.js";
import { assertIssue, issuesOf, minimal, widgets } from "./fixtures.js";

describe("config schema", () => {
  it("accepts the minimal configuration and applies defaults", () => {
    const config = parseConfig(minimal());
    assert.equal(config.default_forge, "main");
    assert.equal(config.workspace.mode, "ephemeral");
    assert.equal(config.jobs.max_attempts, 6);
    assert.equal(config.jobs.stuck_after, "1d");
    assert.equal(config.worker.scheduled, false);
    assert.equal(parseConfig(minimal({ worker: { scheduled: true } })).worker.scheduled, true);
    const repo = widgets(minimal());
    assert.deepEqual(repo.consent, { mode: "auto", label: "bot", on: "bot:on", off: "bot:off" });
    assert.equal(repo.commands.fix, "bot:fix");
    assert.equal(repo.merge.strategy, "squash");
    assert.equal(repo.merge.mode, "direct");
    assert.equal(repo.checks.allow_no_checks, false);
    assert.deepEqual(repo.trust.command_authors, [{ id: "1001", login: "alice" }]);
  });

  it("rejects unknown keys with their path, at every level", () => {
    assertIssue(minimal({ colour: "blue" }), "colour", /unknown key/u);
    assertIssue(minimal({ jobs: { concurency: 2 } }), "jobs.concurency", /unknown key/u);
    assertIssue(
      minimal({ repos: { "octo-org/widgets": { merge: { stratgy: "squash" } } } }),
      'repos["octo-org/widgets"].merge.stratgy',
      /unknown key/u,
    );
    const base = minimal();
    const defaults = { ...(base["defaults"] as object), review: { rounds: 3 } };
    assertIssue({ ...base, defaults }, "defaults.review.rounds", /unknown key/u);
  });

  it("reports every problem of a stage at once", () => {
    const issues = issuesOf(
      minimal({ jobs: { lease: "soon" }, retention: { jobs: 30 }, extra: 1 }),
    );
    assert.deepEqual(issues.map((issue) => issue.path).sort(), [
      "extra",
      "jobs.lease",
      "retention.jobs",
    ]);
  });

  it("requires a version it understands", () => {
    assertIssue(minimal({ version: 2 }), "version", /./u);
    const rest = Object.fromEntries(Object.entries(minimal()).filter(([key]) => key !== "version"));
    assertIssue(rest, "version", /./u);
  });

  it("has no default for the maintainer allowlist", () => {
    const base = minimal();
    const defaults = { roles: base["defaults"] && (base["defaults"] as { roles: unknown }).roles };
    assertIssue(
      { ...base, defaults },
      "defaults.trust.maintainers",
      /required and has no default/u,
    );
    assertIssue(
      { ...base, defaults: { ...defaults, trust: { maintainers: [] } } },
      "defaults.trust.maintainers",
      /./u,
    );
  });

  it("accepts strict durations and sizes only", () => {
    for (const bad of ["5 m", "1.5h", "0s", "5", "05m", "2w"]) {
      assertIssue(minimal({ jobs: { lease: bad } }), "jobs.lease", /duration/u);
    }
    for (const bad of ["20", "20gb", "1.5GB", "0MB", "20 GB"]) {
      assertIssue(minimal({ workspace: { max_disk: bad } }), "workspace.max_disk", /size/u);
    }
    assert.equal(tryParseSize("2KB"), 2048);
    assert.equal(tryParseSize("1GB"), 1024 ** 3);
    assert.equal(tryParseSize("9007199254740993TB"), null);
  });

  it("bounds jobs.stuck_after and accepts zero to turn it off", () => {
    assert.equal(parseConfig(minimal({ jobs: { stuck_after: "1h" } })).jobs.stuck_after, "1h");
    assert.equal(parseConfig(minimal({ jobs: { stuck_after: "14d" } })).jobs.stuck_after, "14d");
    assert.equal(parseConfig(minimal({ jobs: { stuck_after: 0 } })).jobs.stuck_after, 0);
    for (const bad of ["59m", "15d", "0s", "never"]) {
      assertIssue(minimal({ jobs: { stuck_after: bad } }), "jobs.stuck_after", /./u);
    }
  });

  it("rejects a repository slug that could forge a thread key", () => {
    for (const slug of ["widgets", "octo-org/wid gets", "octo-org/widgets#1", "octo:org/widgets"]) {
      const issues = issuesOf(minimal({ repos: { [slug]: {} } }));
      assert.ok(
        issues.some((issue) => /repository's path/u.test(issue.message)),
        slug,
      );
    }
    assert.ok(parseConfig(minimal({ repos: { "octo-group/sub/widgets": {} } })));
  });
});

describe("secrets in configuration", () => {
  const withSecret = (secret: string) => {
    const base = minimal();
    const forges = { main: { ...(base["forges"] as { main: object }).main, webhook: { secret } } };
    return { ...base, forges };
  };

  it("accepts references and parses them", () => {
    assert.ok(parseConfig(withSecret("${env:HAIL_WEBHOOK_SECRET}")));
    assert.ok(parseConfig(withSecret("file:/run/secrets/webhook")));
    assert.deepEqual(parseSecretRef("${env:NAME_1}"), { source: "env", name: "NAME_1" });
    assert.deepEqual(parseSecretRef("file:C:\\secrets\\hook"), {
      source: "file",
      path: "C:\\secrets\\hook",
    });
    assert.equal(parseSecretRef("${env:}"), null);
    assert.equal(parseSecretRef("plain"), null);
  });

  it("refuses a literal where a reference is required", () => {
    assertIssue(withSecret("hunter2"), "forges.main.webhook.secret", /secret reference/u);
  });

  it("refuses anything shaped like a credential anywhere, without echoing it", () => {
    // Invented and deliberately not in any vendor's token format.
    const opaque = ["Zx9", "Qm4Lp7Rt2Vb8", "Nc5Hd1Kf6Wg3", "Ys0Ja9Ue"].join("");
    const cases: [unknown, string][] = [
      [withSecret(opaque), "forges.main.webhook.secret"],
      [minimal({ notices: { max_size: opaque } }), "notices.max_size"],
      [
        minimal({ workspace: { root: `https://user:${opaque}@files.example/work` } }),
        "workspace.root",
      ],
    ];
    for (const [raw, path] of cases) {
      const issues = issuesOf(raw);
      assert.deepEqual(
        issues.map((issue) => issue.path),
        [path],
      );
      assert.match(issues[0]?.message ?? "", /inline secret/u);
      assert.ok(!JSON.stringify(issues).includes(opaque), "the value must not be echoed");
    }
  });
});

describe("instructions", () => {
  const settings = (instructions: object) =>
    minimal({ repos: { "octo-org/widgets": { instructions } } });

  it("is off by default, with a limit for when it is set", () => {
    assert.deepEqual(widgets(minimal()).instructions, { max_size: "32KB" });
  });

  it("takes one file inside the repository and at most 256KB", () => {
    assert.ok(parseConfig(settings({ file: "docs/agent rules.md", max_size: "256KB" })));
    for (const file of ["../AGENTS.md", "/etc/rules.md", "docs\\rules.md", "a`b.md"]) {
      assert.match(issuesOf(settings({ file }))[0]?.path ?? "", /instructions\.file$/u);
    }
    assert.match(issuesOf(settings({ max_size: "257KB" }))[0]?.path ?? "", /max_size$/u);
  });
});
