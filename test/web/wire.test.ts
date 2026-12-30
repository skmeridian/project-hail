import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ISSUE_STATUS_STATES } from "../../src/core/issueStatus.js";
import { STATUS_STATES } from "../../src/core/status.js";
import { publicCode, STATUS_CODES } from "../../src/core/statusReasons.js";
import type { SnapshotEntry, StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { encodeEnvelope, fitEnvelope, parseEnvelope } from "../../src/web/wire.js";

const AT = new Date("2031-03-04T12:00:00.000Z");
const entry: SnapshotEntry = {
  repository: "octo-org/widgets",
  number: 4,
  place: null,
  order: null,
  state: "needs-you",
  who: "maintainer",
  cause: "A fixed sentence.",
  code: "hold",
  assumed: false,
  since: AT,
  next: null,
  doingSince: null,
  reviews: [{ source: "internal", verdict: "pass", forThisHead: true, at: AT }],
  command: "comment: bot:retry",
  kind: "pull-request",
  shadow: false,
  waitsFor: null,
  pullRequest: null,
  parent: null,
  part: null,
  parts: [],
  runs: [],
  usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 },
};
const snapshot: StatusSnapshot = {
  schema: 1,
  readAt: AT,
  everySeconds: 60,
  worker: { state: "running", lastSign: AT },
  pullRequests: { total: 1, shown: 1, counts: { "needs-you": 1 }, entries: [entry] },
  issues: { total: 0, shown: 0, counts: {}, entries: [] },
  health: null,
};
const envelope = {
  schema: 1 as const,
  readAt: AT,
  everySeconds: 60,
  views: [{ readers: ["123"], snapshot }],
  changes: null,
};
const json = (value: unknown): string => JSON.stringify(value);
const parse = (value: unknown) => parseEnvelope(json(value));

describe("status wire envelope", () => {
  it("round trips dates and uses a smaller entry request when the full one is too large", () => {
    const result = parseEnvelope(encodeEnvelope(envelope));
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.envelope, envelope);
    const sized = fitEnvelope((most) => ({
      ...envelope,
      views: Array.from({ length: 50 }, (_, index) => ({
        readers: [String(index)],
        snapshot: {
          ...snapshot,
          pullRequests: {
            ...snapshot.pullRequests,
            entries: Array.from({ length: most }, () => ({
              ...entry,
              cause: "x".repeat(400),
            })),
            shown: most,
            total: most,
          },
        },
      })),
    }));
    assert.equal(parseEnvelope(sized).ok, true);
  });

  it("accepts reports without health from an older sender and validates the health shape", () => {
    const older = Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== "health"));
    const oldReport = parse({ ...envelope, views: [{ readers: ["123"], snapshot: older }] });
    assert.ok(oldReport.ok);
    if (oldReport.ok) {
      assert.equal(oldReport.envelope.views[0]?.snapshot.health, null);
      assert.equal(oldReport.envelope.changes, null);
    }
    assert.equal(
      parse({
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: {
              ...snapshot,
              health: { pauses: [], mergingStopped: false, oldestDue: null, extra: true },
            },
          },
        ],
      }).ok,
      false,
    );
  });

  it("accepts older entries without a path and rejects hostile or unordered path values", () => {
    const olderEntry = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "path"));
    const old = parse({
      ...envelope,
      views: [
        {
          readers: ["123"],
          snapshot: {
            ...snapshot,
            pullRequests: { ...snapshot.pullRequests, entries: [olderEntry] },
          },
        },
      ],
    });
    assert.ok(old.ok);
    if (old.ok)
      assert.equal(old.envelope.views[0]?.snapshot.pullRequests.entries[0]?.path, undefined);
    for (const path of [
      [{ step: "secret", at: AT }],
      [{ step: "built", at: "not a time" }],
      [
        { step: "built", at: new Date(AT.getTime() + 1) },
        { step: "planned", at: AT },
      ],
      Array.from({ length: 21 }, () => ({ step: "built", at: AT })),
    ]) {
      const candidate = { ...entry, path };
      assert.equal(
        parse({
          ...envelope,
          views: [
            {
              readers: ["123"],
              snapshot: {
                ...snapshot,
                pullRequests: { ...snapshot.pullRequests, entries: [candidate] },
              },
            },
          ],
        }).ok,
        false,
      );
    }
  });

  it("checks every field in the optional changes block", () => {
    const changes = {
      revision: 1,
      state: "on",
      people: [],
      settings: [],
      agents: [],
      max: {},
      loosen: [],
      results: [],
    };
    assert.equal(parse({ ...envelope, changes }).ok, true);
    for (const [field, value] of Object.entries({
      revision: -1,
      state: "unknown",
      people: [{}],
      settings: [
        {
          repo: null,
          path: "secret",
          value: null,
          source: "file",
          by: null,
          at: null,
          until: null,
          covers: false,
          beaten: false,
        },
      ],
      agents: [{ name: "alpha", models: Array(51).fill("model") }],
      max: { secret: 1 },
      loosen: ["secret"],
      results: [{ id: "bad", state: "applied", reason: null, at: AT }],
    }))
      assert.equal(
        parse({ ...envelope, changes: { ...changes, [field]: value } }).ok,
        false,
        field,
      );
  });

  it("accepts snapshots containing every pull request and issue state", () => {
    const makeEntries = (states: readonly string[], start: number, kind: SnapshotEntry["kind"]) =>
      states.map((state, offset) => ({
        ...entry,
        state,
        number: start + offset,
        kind,
        shadow: kind === "pull-request" ? false : null,
      }));
    const pullRequests = makeEntries(STATUS_STATES, 1, "pull-request");
    const issues = makeEntries(ISSUE_STATUS_STATES, STATUS_STATES.length + 1, "issue");
    const all = {
      ...snapshot,
      pullRequests: {
        total: STATUS_STATES.length,
        shown: STATUS_STATES.length,
        counts: {},
        entries: pullRequests,
      },
      issues: {
        total: ISSUE_STATUS_STATES.length,
        shown: ISSUE_STATUS_STATES.length,
        counts: {},
        entries: issues,
      },
    };
    assert.equal(parse({ ...envelope, views: [{ readers: ["123"], snapshot: all }] }).ok, true);
  });

  it("takes every code that a snapshot can hold, and the repository names of every code host", () => {
    const own = ["budget-of-my-own", "hold-again", "no-progress-hold", "hold-expired"];
    const codes = [...STATUS_CODES, ...own].map((known) => publicCode(known));
    const names = ["octo-org/widgets", "group/sub/project"];
    for (const patch of [
      ...codes.map((code) => ({ code })),
      ...names.map((repository) => ({ repository })),
    ]) {
      const entries = [{ ...entry, ...patch }];
      const view = { ...snapshot, pullRequests: { ...snapshot.pullRequests, entries } };
      const parsed = parse({ ...envelope, views: [{ readers: ["123"], snapshot: view }] });
      assert.equal(parsed.ok, true, JSON.stringify(patch));
    }
  });

  it("does not repeat a key of the counts, whatever is wrong with it", () => {
    for (const counts of ['{"secret-word":1}', '{"secret-word":0}', '{"secret-word":"x"}']) {
      const raw = json(envelope).replace('{"needs-you":1}', counts);
      assert.deepEqual(parseEnvelope(raw), {
        ok: false,
        why: "field:views.0.snapshot.pullRequests.counts",
      });
    }
  });

  it("drops a key named after the prototype instead of storing it", () => {
    const parsed = parseEnvelope(json(envelope).replace('{"needs-you":1}', '{"__proto__":"x"}'));
    assert.ok(parsed.ok);
    const counts = parsed.envelope.views[0]?.snapshot.pullRequests.counts ?? null;
    assert.deepEqual(counts, {});
    assert.ok(counts !== null && !Object.hasOwn(counts, "__proto__"));
  });

  it("sends no entries rather than nothing when many views do not fit", () => {
    const pauses = Array.from({ length: 20 }, (_, index) => ({
      program: "other" as const,
      reason: "other" as const,
      until: new Date(AT.getTime() + index * 1000),
    }));
    const views = (most: number) =>
      Array.from({ length: 100 }, (_, index) => {
        const entries = Array.from({ length: most }, () => ({ ...entry, cause: "x".repeat(400) }));
        const pullRequests = { ...snapshot.pullRequests, total: 50, shown: most, entries };
        return {
          readers: [String(index)],
          snapshot: {
            ...snapshot,
            health: { pauses, mergingStopped: true, oldestDue: null },
            pullRequests,
          },
        };
      });
    const raw = fitEnvelope((most) => ({ ...envelope, views: views(most) }));
    assert.ok(Buffer.byteLength(raw, "utf8") <= 256 * 1024);
    const parsed = parseEnvelope(raw);
    assert.ok(parsed.ok);
    assert.equal(parsed.envelope.views[0]?.snapshot.pullRequests.shown, 0);
    assert.equal(parsed.envelope.views[0]?.snapshot.pullRequests.total, 50);
    assert.equal(parsed.envelope.views[0]?.snapshot.health?.pauses.length, 20);
  });

  it("reduces per-entry run history before reducing entries", () => {
    const attempts: number[] = [];
    const raw = fitEnvelope((most, runMost = 10) => {
      attempts.push(runMost);
      const runs = Array.from({ length: runMost }, () => ({
        job: "review" as const,
        model: "model",
        effort: null,
        startedAt: AT,
        endedAt: null,
        ended: "running" as const,
        tokens: null,
        costUsd: null,
      }));
      const entries = Array.from({ length: most }, (_, index) => ({
        ...entry,
        number: index + 1,
        runs,
        cause: "x".repeat(400),
      }));
      return {
        ...envelope,
        views: Array.from({ length: 8 }, (_, index) => ({
          readers: [String(index)],
          snapshot: {
            ...snapshot,
            pullRequests: { ...snapshot.pullRequests, total: most, shown: most, entries },
          },
        })),
      };
    });
    assert.ok(parseEnvelope(raw).ok);
    assert.deepEqual(attempts.slice(0, 3), [10, 3, 0]);
  });

  it("rejects unknown keys at each object level", () => {
    const variants: unknown[] = [
      { ...envelope, extra: true },
      { ...envelope, views: [{ readers: ["123"], snapshot, extra: true }] },
      { ...envelope, views: [{ readers: ["123"], snapshot: { ...snapshot, extra: true } }] },
      {
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: { ...snapshot, worker: { ...snapshot.worker, extra: true } },
          },
        ],
      },
      {
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: { ...snapshot, pullRequests: { ...snapshot.pullRequests, extra: true } },
          },
        ],
      },
      {
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: {
              ...snapshot,
              pullRequests: { ...snapshot.pullRequests, entries: [{ ...entry, extra: true }] },
            },
          },
        ],
      },
      {
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: {
              ...snapshot,
              pullRequests: {
                ...snapshot.pullRequests,
                entries: [
                  {
                    ...entry,
                    reviews: [
                      {
                        source: "internal",
                        verdict: "pass",
                        forThisHead: true,
                        at: AT,
                        extra: true,
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
      },
      {
        ...envelope,
        views: [
          {
            readers: ["123"],
            snapshot: {
              ...snapshot,
              pullRequests: {
                ...snapshot.pullRequests,
                entries: [
                  { ...entry, parts: [{ number: 1, issue: null, done: false, extra: true }] },
                ],
              },
            },
          },
        ],
      },
    ];
    for (const value of variants) assert.equal(parse(value).ok, false);
  });

  it("rejects an unknown order kind and out-of-range place or position", () => {
    const withEntry = (patch: Record<string, unknown>) => ({
      ...envelope,
      views: [
        {
          readers: ["123"],
          snapshot: {
            ...snapshot,
            issues: { ...snapshot.issues, entries: [{ ...entry, ...patch }] },
          },
        },
      ],
    });
    assert.equal(parse(withEntry({ order: { kind: "later", position: null } })).ok, false);
    assert.equal(parse(withEntry({ place: 100_001 })).ok, false);
    assert.equal(parse(withEntry({ order: { kind: "position", position: 1001 } })).ok, false);
  });

  it("rejects out-of-shape values with a field path and no value", () => {
    const changedEntry = (patch: Record<string, unknown>): unknown => ({
      ...envelope,
      views: [
        {
          readers: ["123"],
          snapshot: {
            ...snapshot,
            pullRequests: { ...snapshot.pullRequests, entries: [{ ...entry, ...patch }] },
          },
        },
      ],
    });
    const changedSnapshot = (patch: Record<string, unknown>): unknown => ({
      ...envelope,
      views: [{ readers: ["123"], snapshot: { ...snapshot, ...patch } }],
    });
    const badReview = { source: "internal", verdict: "pass", forThisHead: true, at: AT };
    const changedReview = (patch: Record<string, unknown>): unknown =>
      changedEntry({ reviews: [{ ...badReview, ...patch }] });
    const changedView = (readers: unknown, views = [{ readers, snapshot }]): unknown => ({
      ...envelope,
      views,
    });
    const mutations: readonly unknown[] = [
      { ...envelope, schema: 2 },
      { ...envelope, readAt: "yesterday" },
      // It would call the older view inside it fresh.
      { ...envelope, readAt: new Date(AT.getTime() + 1) },
      { ...envelope, everySeconds: 0 },
      { ...envelope, everySeconds: 2_147_483_648 },
      changedView(["x"]),
      changedView(Array.from({ length: 201 }, (_, index) => String(index))),
      changedView(
        ["123"],
        Array.from({ length: 101 }, (_, index) => ({ readers: [String(index)], snapshot })),
      ),
      changedSnapshot({ schema: 0 }),
      changedSnapshot({ readAt: "bad" }),
      changedSnapshot({ everySeconds: 0 }),
      changedSnapshot({ worker: { state: "busy", lastSign: null } }),
      changedSnapshot({ worker: { state: "running", lastSign: "bad" } }),
      changedSnapshot({ pullRequests: { ...snapshot.pullRequests, total: -1 } }),
      changedSnapshot({ pullRequests: { ...snapshot.pullRequests, shown: 0 } }),
      changedSnapshot({ pullRequests: { ...snapshot.pullRequests, counts: { extra: 1 } } }),
      changedSnapshot({ pullRequests: { ...snapshot.pullRequests, counts: { "needs-you": 0 } } }),
      changedSnapshot({
        pullRequests: {
          ...snapshot.pullRequests,
          entries: Array.from({ length: 51 }, () => entry),
          shown: 51,
          total: 51,
        },
      }),
      changedEntry({ repository: "widgets" }),
      changedEntry({ repository: "a/" + "x".repeat(399) }),
      changedEntry({ repository: "octo-org/wid\u202egets" }),
      changedEntry({ number: 0 }),
      changedEntry({ number: 2_147_483_648 }),
      changedEntry({ state: "invented" }),
      changedEntry({ who: "team" }),
      changedEntry({ cause: "x".repeat(401) }),
      changedEntry({ cause: "bad\u202e" }),
      changedEntry({ code: "bad code" }),
      changedEntry({ code: "x".repeat(81) }),
      changedEntry({ assumed: "false" }),
      changedEntry({ since: "bad" }),
      changedEntry({ next: "bad" }),
      changedEntry({ doingSince: "bad" }),
      changedReview({ source: "operator-named" }),
      changedReview({ verdict: "accepted" }),
      changedReview({ forThisHead: "yes" }),
      changedReview({ at: "bad" }),
      changedEntry({ reviews: Array.from({ length: 11 }, () => badReview) }),
      changedEntry({ command: "x".repeat(401) }),
      changedEntry({ command: "bad\u200e" }),
      changedEntry({ kind: "other" }),
      changedEntry({ kind: "issue" }),
      changedEntry({ shadow: "false" }),
      changedEntry({ waitsFor: 0 }),
      changedEntry({ pullRequest: 0 }),
      changedEntry({ parent: 0 }),
      changedEntry({ part: 0 }),
      changedEntry({
        parts: Array.from({ length: 21 }, () => ({ number: 1, issue: null, done: false })),
      }),
      changedEntry({ parts: [{ number: 0, issue: null, done: false }] }),
      changedEntry({
        runs: [
          {
            job: "review",
            model: "bad model",
            effort: null,
            startedAt: AT,
            endedAt: null,
            ended: "done",
            tokens: 1,
            costUsd: 0,
          },
        ],
      }),
      changedEntry({
        runs: [
          {
            job: "review",
            model: "",
            effort: null,
            startedAt: AT,
            endedAt: null,
            ended: "unknown",
            tokens: null,
            costUsd: null,
          },
        ],
      }),
      changedEntry({ usage: { runs: 0, tokens: 0, costUsd: 0, unpriced: 0, extra: true } }),
      {
        ...envelope,
        views: [
          { readers: ["123"], snapshot },
          { readers: ["123"], snapshot },
        ],
      },
    ];
    for (const value of mutations) {
      const result = parse(value);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.why, /^field:/u);
    }
  });

  it("refuses overlarge or malformed JSON before returning values", () => {
    assert.deepEqual(parseEnvelope("x".repeat(256 * 1024 + 1)), { ok: false, why: "size" });
    assert.equal(parseEnvelope("not json").ok, false);
  });
});
