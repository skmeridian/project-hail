import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { healthPage } from "../../src/web/healthPage.js";
import { html } from "../../src/util/html.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const base: StatusSnapshot = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  worker: { state: "running", lastSign: NOW },
  pullRequests: { total: 0, shown: 0, counts: {}, entries: [] },
  issues: { total: 0, shown: 0, counts: {}, entries: [] },
  health: { pauses: [], mergingStopped: false, oldestDue: null },
};
const words = (text: string): string =>
  text
    .replace(/<style>[^]*?<\/style>/u, "")
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ");

describe("health page", () => {
  it("puts the first sentence in the required worst-first order", () => {
    const checks: readonly [StatusSnapshot, Date, string][] = [
      [
        { ...base, readAt: new Date(NOW.getTime() - 61 * 60_000) },
        NOW,
        "How things stand now is not known.",
      ],
      [{ ...base, worker: { state: "stopped", lastSign: null } }, NOW, "Hail is not running."],
      [{ ...base, worker: { state: "lost", lastSign: null } }, NOW, "Hail does not answer."],
      [
        { ...base, worker: { state: "unknown", lastSign: null }, health: null },
        NOW,
        "It is not known whether Hail is running.",
      ],
      [
        { ...base, health: { pauses: [], mergingStopped: true, oldestDue: null } },
        NOW,
        "Merging is stopped by a person.",
      ],
      [
        {
          ...base,
          health: {
            pauses: [{ program: "all", reason: "other", until: null }],
            mergingStopped: false,
            oldestDue: null,
          },
        },
        NOW,
        "Everything is paused.",
      ],
      [
        {
          ...base,
          health: {
            pauses: [{ program: "codex", reason: "other", until: null }],
            mergingStopped: false,
            oldestDue: null,
          },
        },
        NOW,
        "Some AI programs are paused.",
      ],
      [
        {
          ...base,
          health: {
            pauses: [],
            mergingStopped: false,
            oldestDue: { job: "event", since: new Date(NOW.getTime() - 31 * 60_000) },
          },
        },
        NOW,
        "A job has waited for more than 30 minutes.",
      ],
      [base, NOW, "All is well."],
    ];
    for (const [snapshot, now, sentence] of checks) {
      const text = words(healthPage(snapshot, { now }));
      assert.ok(
        text.includes(sentence) && text.indexOf(sentence) < text.indexOf(" Reported "),
        sentence,
      );
    }
    const both = {
      ...base,
      health: {
        pauses: [],
        mergingStopped: true,
        oldestDue: { job: "event" as const, since: new Date(NOW.getTime() - 60 * 60_000) },
      },
    };
    assert.match(words(healthPage(both, { now: NOW })), /Merging is stopped by a person\./u);
  });

  it("never says that all is well when the report is late, and shows nothing of one that is too old", () => {
    const at = (minutes: number, snapshot = base): string =>
      words(healthPage(snapshot, { now: new Date(NOW.getTime() + minutes * 60_000) }));
    assert.match(at(10), /All is well\./u);
    assert.match(at(11), /The report is overdue\. The last one named nothing that is wrong now\./u);
    assert.doesNotMatch(at(11), /All is well/u);
    const stopped = { ...base, worker: { state: "stopped", lastSign: null } } as const;
    assert.match(
      at(11, stopped),
      /The report is overdue\. The last one said: Hail is not running\./u,
    );
    const oldestDue = { job: "event", since: new Date(NOW.getTime() - 25 * 60_000) } as const;
    const waiting = { ...base, health: { pauses: [], mergingStopped: false, oldestDue } };
    assert.match(at(11, waiting), /The last one named nothing that is wrong now/u);
    assert.match(at(61), /How things stand now is not known\. Reported 1 h 1 min ago/u);
    assert.doesNotMatch(at(61), /Hail is running|Merging|Pauses|Waiting longest/u);
  });

  it("says explicitly when health was not reported", () => {
    const text = words(healthPage({ ...base, health: null }, { now: NOW }));
    assert.match(text, /Hail is running, but it did not report the rest\./u);
    assert.doesNotMatch(text, /All is well/u);
  });

  it("shows every program, plain reasons, practical steps and due job time", () => {
    const programs = [
      "claude-code",
      "codex",
      "gemini",
      "opencode",
      "aider",
      "other",
      "all",
    ] as const;
    const health = {
      pauses: programs.map((program, index) => ({
        program,
        reason: (["allowance", "sign-in", "outdated", "other"] as const)[index % 4] ?? "other",
        until: index % 2 === 0 ? null : new Date(NOW.getTime() + 10 * 60_000),
      })),
      mergingStopped: true,
      oldestDue: {
        job: "run.resolve-conflict" as const,
        since: new Date(NOW.getTime() - 35 * 60_000),
      },
    };
    const text = words(healthPage({ ...base, health }, { now: NOW }));
    for (const program of [
      "Claude Code",
      "Codex",
      "Gemini",
      "OpenCode",
      "Aider",
      "Another AI program",
      "Everything",
    ])
      assert.match(text, new RegExp(program, "u"));
    assert.match(
      text,
      /Claude Code: its allowance is used up\. It stays until a person ends it\./u,
    );
    assert.match(
      text,
      /Codex: a person has to sign it in on the computer of Hail\. It ends in 10 min/u,
    );
    assert.match(text, /Gemini: a person has to update it/u);
    assert.match(text, /hail kill-switch off/u);
    assert.match(text, /solving a merge conflict, since 35 min ago/u);
    assert.match(text, /Reported 0 min ago/u);
  });

  it("forgets a pause that ended after the report", () => {
    const pause = { program: "all", reason: "other", until: new Date(NOW.getTime() - 1) } as const;
    const health = { pauses: [pause], mergingStopped: false, oldestDue: null };
    assert.match(
      words(healthPage({ ...base, health }, { now: NOW })),
      /All is well\..*Pauses None\./u,
    );
  });

  it("escapes untrusted values and links back without a script", () => {
    const hostile = `"><script>bad()</script>`;
    const text = healthPage(
      { ...base, worker: { state: "unknown" as const, lastSign: null } },
      { now: NOW, footer: html`${hostile}` },
    );
    assert.match(text, /href="\/"/u);
    assert.match(text, /&lt;script&gt;bad\(\)&lt;\/script&gt;/u);
    assert.doesNotMatch(text, /<script/u);
  });
});
