import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { DEFAULT_ASK_FIRST_PATHS } from "../../src/config/schema/build.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const repo = "octo-org/widgets";

function withBuild(where: "defaults" | "repo", build: Raw, other: Raw = {}): Raw {
  const base = minimal();
  const defaults = { ...(base["defaults"] as Raw), ...(where === "defaults" ? { build } : other) };
  return { ...base, defaults, repos: { [repo]: where === "repo" ? { build } : other } };
}

const warned = (build: Raw, mode?: string): string[] =>
  checkConfig(
    minimal({
      repos: { [repo]: mode === undefined ? { build } : { mode, build } },
    }),
  )
    .warnings.filter(({ message }) => /no effect yet/u.test(message))
    .map(({ path }) => path);

describe("build settings", () => {
  it("defaults to off, with a split and no plan approval", () => {
    const { build } = widgets(minimal());
    assert.equal(build.enabled, false);
    assert.equal(build.label, "bot:build");
    assert.deepEqual(build.plan_approval, { mode: "never", labels: [] });
    assert.deepEqual(build.ask_first.labels, []);
    assert.deepEqual(build.ask_first.words, []);
    assert.deepEqual(build.ask_first.paths, [...DEFAULT_ASK_FIRST_PATHS]);
    assert.equal(build.oversized, "split");
    assert.equal(build.split_notice, "comment");
    assert.equal(build.max_open_prs, 3);
    assert.equal(build.attempts, 2);
    assert.equal(build.corrections, 2);
    assert.equal(build.max_rechecks, 2);
    assert.equal(build.max_replans, 2);
    assert.equal(build.unread_wait, "1h");
    assert.equal(build.place_notice_after, "2h");
    assert.equal(build.pr_title, "{title} (#{issue})");
    assert.deepEqual(build.never_documentation, [
      "**/prompts/**",
      "**/AGENTS.md",
      "**/CLAUDE.md",
      "**/GEMINI.md",
      "**/SKILL.md",
      "**/.cursorrules",
      "**/.github/copilot-instructions.md",
      "**/.claude/**",
      "**/.cursor/rules/**",
    ]);
    assert.equal(build.max_share, 0.5);
    assert.equal(build.max_parts, 5);
    assert.deepEqual(build.order.priorities, ["P0", "P1", "P2", "P3"]);
    assert.equal(build.order.bug, "bug");
    assert.equal("top" in build.order, false);
  });

  it("accepts the edges of each bound", () => {
    const { build } = widgets(
      withBuild("repo", {
        max_open_prs: 1,
        attempts: 10,
        max_rechecks: 1,
        max_share: 1,
        max_parts: 20,
        plan_approval: { mode: "always", labels: [] },
        order: { priorities: [] },
      }),
    );
    assert.equal(build.max_open_prs, 1);
    assert.equal(build.attempts, 10);
    assert.equal(build.max_rechecks, 1);
    assert.equal(build.max_share, 1);
    assert.equal(build.max_parts, 20);
    assert.equal(build.plan_approval.mode, "always");
    assert.deepEqual(build.order.priorities, []);
    assert.equal(
      widgets(withBuild("repo", { max_open_prs: 20, attempts: 1, max_parts: 2 })).build.max_parts,
      2,
    );
  });

  it("rejects a bound, an unknown value and an unknown key", () => {
    const rejected: readonly [Raw, string, RegExp][] = [
      [{ max_open_prs: 0 }, "defaults.build.max_open_prs", /from 1 to 20/u],
      [{ max_open_prs: 21 }, "defaults.build.max_open_prs", /from 1 to 20/u],
      [{ attempts: 0 }, "defaults.build.attempts", /from 1 to 10/u],
      [{ attempts: 11 }, "defaults.build.attempts", /from 1 to 10/u],
      [{ max_rechecks: 0 }, "defaults.build.max_rechecks", /from 1 to 10/u],
      [{ corrections: 6 }, "defaults.build.corrections", /from 0 to 5/u],
      [{ max_rechecks: 11 }, "defaults.build.max_rechecks", /from 1 to 10/u],
      [{ pr_title: "{title}" }, "defaults.build.pr_title", /must contain/u],
      [{ pr_title: "{author} {issue}" }, "defaults.build.pr_title", /only \{title\}/u],
      [{ max_replans: 11 }, "defaults.build.max_replans", /from 0 to 10/u],
      [{ unread_wait: "4m" }, "defaults.build.unread_wait", /from 5m to 24h/u],
      [{ unread_wait: "25h" }, "defaults.build.unread_wait", /from 5m to 24h/u],
      [{ place_notice_after: "31d" }, "defaults.build.place_notice_after", /from 1m to 30d/u],
      [{ place_notice_after: "0s" }, "defaults.build.place_notice_after", /duration/u],
      [
        { never_documentation: Array.from({ length: 65 }, () => "src/**") },
        "defaults.build.never_documentation",
        /at most 64/u,
      ],
      [{ max_parts: 1 }, "defaults.build.max_parts", /from 2 to 20/u],
      [{ max_parts: 21 }, "defaults.build.max_parts", /from 2 to 20/u],
      [{ max_share: 0 }, "defaults.build.max_share", /greater than 0/u],
      [{ max_share: 1.1 }, "defaults.build.max_share", /at most 1/u],
      [{ max_share: "half" }, "defaults.build.max_share", /number/u],
      [{ oversized: "later" }, "defaults.build.oversized", /Invalid option/u],
      [{ split_notice: "email" }, "defaults.build.split_notice", /Invalid option/u],
      [{ extra: true }, "defaults.build.extra", /unknown key/u],
      [
        { ask_first: { paths: Array.from({ length: 65 }, () => "src/**") } },
        "defaults.build.ask_first.paths",
        /at most 64/u,
      ],
      [
        { ask_first: { labels: Array.from({ length: 33 }, (_, index) => `L${String(index)}`) } },
        "defaults.build.ask_first.labels",
        /at most 32/u,
      ],
      [{ ask_first: { words: [""] } }, "defaults.build.ask_first.words[0]", /Too small/u],
      [
        { order: { priorities: Array.from({ length: 17 }, (_, index) => `P${String(index)}`) } },
        "defaults.build.order.priorities",
        /at most 16/u,
      ],
      [
        {
          plan_approval: { labels: Array.from({ length: 17 }, (_, index) => `L${String(index)}`) },
        },
        "defaults.build.plan_approval.labels",
        /at most 16/u,
      ],
    ];
    for (const [build, path, message] of rejected)
      assertIssue(withBuild("defaults", build), path, message);
  });

  it("keeps the build label different from the pull request opt-in label", () => {
    assertIssue(
      withBuild("repo", { label: "bot" }),
      `repos["${repo}"].build.label`,
      /must differ/u,
    );
    assertIssue(
      withBuild("repo", { label: "BOT" }),
      `repos["${repo}"].build.label`,
      /must differ/u,
    );
    const base = minimal();
    const defaults = {
      ...(base["defaults"] as Raw),
      consent: { mode: "label", label: "ship" },
      build: { label: "Ship" },
    };
    assertIssue({ ...base, defaults }, "defaults.build.label", /must differ/u);
    const command = widgets(
      minimal({ repos: { [repo]: { consent: { mode: "command" }, build: { label: "bot" } } } }),
    );
    assert.equal(command.build.label, "bot");
    assert.equal(command.consent.mode, "command");
    const branch = widgets(
      minimal({
        repos: {
          [repo]: { consent: { mode: "branch", pattern: "hail/*" }, build: { label: "bot" } },
        },
      }),
    );
    assert.equal(branch.build.label, "bot");
  });

  it("requires an approval label only when the mode is labels", () => {
    const message = /must name at least one label/u;
    assertIssue(
      withBuild("defaults", { plan_approval: { mode: "labels" } }),
      "defaults.build.plan_approval.labels",
      message,
    );
    assertIssue(
      withBuild("repo", { plan_approval: { mode: "labels" } }),
      "defaults.build.plan_approval.labels",
      message,
    );
    assertIssue(
      withBuild("repo", { plan_approval: { mode: "labels", labels: [] } }),
      `repos["${repo}"].build.plan_approval.labels`,
      message,
    );
    assert.equal(
      widgets(withBuild("repo", { plan_approval: { mode: "labels", labels: ["ship"] } })).build
        .plan_approval.labels[0],
      "ship",
    );
  });

  it("rejects ranking labels that differ only by case, at the later path", () => {
    assertIssue(
      withBuild("defaults", { order: { priorities: ["P0", "p0"] } }),
      "defaults.build.order.priorities[1]",
      /ranking labels must differ/u,
    );
    assertIssue(
      withBuild("defaults", { order: { top: "P0" } }),
      "defaults.build.order.top",
      /ranking labels must differ/u,
    );
    assertIssue(
      withBuild("defaults", { order: { top: "Bug", bug: "bug" } }),
      "defaults.build.order.bug",
      /ranking labels must differ/u,
    );
  });

  it("warns when a setting changes, and stays quiet at the defaults", () => {
    assert.deepEqual(warned({ enabled: false, label: "bot:build", attempts: 2 }), []);
    assert.deepEqual(warned({ enabled: true }, "off"), []);
    const changed = warned({ enabled: true, label: "ship" });
    assert.ok(changed.some((path) => path.endsWith("build.enabled")));
    assert.ok(changed.some((path) => path.endsWith("build.label")));
  });
});
