import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stringify } from "yaml";

import { plainVersion } from "../../src/cli/buildVersion.js";
import {
  QUICK_IDS,
  backupNameTime,
  ageOf,
  doctorExit,
  formatDoctor,
  grantsFromApp,
  grantsFromToken,
  judgeAgents,
  quotedVersion,
  judgeBackup,
  judgeConfig,
  judgeDatabase,
  judgeDisk,
  judgeEvents,
  judgeForges,
  judgeJanitor,
  judgeMemory,
  judgeNotices,
  judgeSecrets,
  judgeWorker,
  judgeWork,
  judgeQuickSettings,
  needsOf,
} from "../../src/cli/doctor.js";
import { gatherDoctor } from "../../src/cli/doctorGather.js";
import type { DoctorPorts } from "../../src/cli/doctorGather.js";
import {
  eventVia,
  janitorFromHostSigns,
  newestWorkerStoppedCleanly,
} from "../../src/cli/doctorRead.js";
import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { minimal } from "../config/fixtures.js";
import { testContext } from "./support.js";

const MARKER = "marker-db-down";
const DAY = 24 * 60 * 60 * 1000;

function ready<T>(value: T): () => Promise<T> {
  return () => Promise.resolve(value);
}

function ports(over: Partial<DoctorPorts> = {}): DoctorPorts {
  return {
    config: ready({ state: "loaded", warnings: 0, stopsWorker: false }),
    database: ready({ state: "current" }),
    worker: ready({
      running: 1,
      versions: ["0.0.0 (unknown)"],
      lastSign: new Date(0),
      stoppedCleanly: false,
      now: new Date(0),
    }),
    disk: ready({ state: "above" }),
    memory: ready({ state: "above" }),
    work: ready({ due: 0, busyHeartbeat: false, lastActivityAt: new Date(), now: new Date() }),
    quickSettings: ready({ pausedRoles: [], killSwitch: false }),
    forges: ready([{ kind: "none" }]),
    agents: ready([{ kind: "none" }]),
    events: ready([{ state: "no-repo" }]),
    secrets: ready([{ state: "none" }]),
    janitor: ready({ state: "seen", recent: true }),
    notices: ready({ state: "count", open: 0 }),
    ...over,
  };
}

describe("doctor judgements", () => {
  it("says when the changes made on the website are not used", () => {
    const about = (website: "refused" | "unread") =>
      judgeConfig({ state: "loaded", warnings: 0, stopsWorker: false, website });
    assert.equal(about("refused").level, "problem");
    assert.match(about("refused").detail, /config check --stored/u);
    assert.equal(about("unread").level, "problem");
  });

  it("names a problem, a warning and an ok without a setting's value", () => {
    assert.equal(judgeConfig({ state: "invalid" }).level, "problem");
    assert.equal(
      judgeConfig({ state: "loaded", warnings: 1, stopsWorker: false }).level,
      "warning",
    );
    assert.equal(judgeConfig({ state: "loaded", warnings: 0, stopsWorker: false }).level, "ok");
    assert.equal(judgeDatabase({ state: "unset" }).detail, "HAIL_DATABASE_URL is not set");
    assert.equal(judgeDatabase({ state: "unreachable" }).level, "problem");
    assert.equal(judgeDatabase({ state: "behind" }).level, "problem");
    assert.equal(judgeDatabase({ state: "current" }).level, "ok");
    assert.match(judgeDisk({ state: "below" }).detail, /workspace\.min_free_disk/u);
    assert.equal(judgeDisk({ state: "below" }).level, "warning");
    assert.doesNotMatch(judgeDisk({ state: "below" }).detail, /\d/u);
    assert.equal(judgeDisk({ state: "unset" }).level, "warning");
    assert.equal(judgeMemory({ state: "unreadable" }).level, "problem");
    assert.equal(judgeMemory({ state: "below" }).level, "warning");
    assert.equal(judgeMemory({ state: "above" }).level, "ok");
    assert.equal(judgeMemory({ state: "below" }).level, "warning");
    const worker = judgeWorker(
      {
        running: 1,
        versions: ["postgres://secret.example.test/hail"],
        lastSign: new Date(),
        stoppedCleanly: false,
        now: new Date(),
      },
      plainVersion,
    );
    assert.equal(worker.level, "ok");
    assert.match(worker.detail, /Versions: \?/u);
    assert.doesNotMatch(worker.detail, /secret\.example/u);
    const idle = judgeWorker(
      {
        running: 0,
        versions: [],
        lastSign: new Date(1_000),
        stoppedCleanly: true,
        now: new Date(1_000),
        scheduled: true,
      },
      plainVersion,
    );
    assert.equal(idle.level, "warning");
    assert.match(idle.detail, /worker\.scheduled/u);
    assert.equal(
      judgeWorker(
        {
          running: 0,
          versions: [],
          lastSign: new Date(0),
          stoppedCleanly: true,
          now: new Date(10 * 60_000),
          scheduled: false,
        },
        plainVersion,
      ).level,
      "warning",
    );
    assert.equal(
      judgeWorker(
        {
          running: 0,
          versions: [],
          lastSign: new Date(0),
          stoppedCleanly: true,
          now: new Date(16 * 60_000),
          scheduled: false,
        },
        plainVersion,
      ).level,
      "problem",
    );
    assert.equal(
      judgeWorker(
        {
          running: 1,
          versions: [],
          lastSign: new Date(),
          stoppedCleanly: false,
          now: new Date(),
          needsAgent: true,
          withAgent: false,
        },
        plainVersion,
      ).level,
      "problem",
    );
    const old = judgeWorker(
      {
        running: 0,
        versions: [],
        lastSign: new Date(0),
        stoppedCleanly: true,
        now: new Date(DAY + 1),
      },
      plainVersion,
    );
    assert.equal(old.level, "problem");
    assert.equal(
      judgeWorker(
        { running: 0, versions: [], lastSign: null, stoppedCleanly: false, now: new Date() },
        plainVersion,
      ).level,
      "problem",
    );
  });

  it("warns when a live worker has a different Hail version", () => {
    const check = judgeWorker(
      {
        running: 1,
        versions: ["0.0.0 (unknown)"],
        lastSign: new Date(0),
        stoppedCleanly: false,
        now: new Date(0),
        expectedVersion: "1.2.3 (unknown)",
      },
      plainVersion,
    );
    assert.equal(check.level, "warning");
    assert.match(check.detail, /Restart it after an update/u);
  });

  it("finds due work that has made no progress while letting a beating long job run", () => {
    assert.equal(
      judgeWork({
        due: 2,
        busyHeartbeat: false,
        lastActivityAt: new Date(0),
        now: new Date(31 * 60_000),
      }).level,
      "problem",
    );
    assert.equal(
      judgeWork({
        due: 2,
        busyHeartbeat: true,
        lastActivityAt: new Date(0),
        now: new Date(31 * 60_000),
      }).level,
      "ok",
    );
    assert.equal(
      judgeWork({
        due: 0,
        busyHeartbeat: false,
        lastActivityAt: new Date(0),
        now: new Date(31 * 60_000),
      }).level,
      "ok",
    );
  });

  it("measures due work from the later of activity and when the oldest job became due", () => {
    assert.equal(
      judgeWork({
        due: 1,
        busyHeartbeat: false,
        lastActivityAt: new Date(0),
        oldestDueAt: new Date(10 * 60_000),
        now: new Date(11 * 60_000),
      }).level,
      "ok",
    );
    assert.equal(
      judgeWork({
        due: 1,
        busyHeartbeat: false,
        lastActivityAt: new Date(0),
        oldestDueAt: new Date(0),
        now: new Date(31 * 60_000),
      }).level,
      "problem",
    );
  });

  it("warns when every needed agent is paused or the kill switch blocks writes", () => {
    assert.equal(
      judgeQuickSettings({ pausedRoles: ["review"], killSwitch: false })[0]?.level,
      "warning",
    );
    assert.equal(judgeQuickSettings({ pausedRoles: [], killSwitch: true })[1]?.level, "warning");
  });

  it("omits quick polling event checks when no successful poll timestamp is available", async () => {
    const checks = await gatherDoctor(
      ports({
        events: ready([
          {
            state: "none",
            repo: "octo-org/widgets",
            pollingExpected: true,
          },
        ]),
      }),
      { quick: true },
    );
    assert.equal(
      checks.some((check) => check.id === "events"),
      false,
    );
  });

  it("checks the newest configured backup in quick runs and warns only in full runs when unset", async () => {
    assert.equal(judgeBackup({ state: "none" }).level, "problem");
    assert.equal(judgeBackup({ state: "seen", ageMs: 27 * DAY }).level, "problem");
    assert.equal(judgeBackup({ state: "seen", ageMs: -1 }).level, "problem");
    assert.equal(judgeBackup({ state: "seen", ageMs: DAY }).level, "ok");
    const quick = await gatherDoctor(ports({ backup: ready({ state: "unset" }) }), { quick: true });
    assert.equal(
      quick.some((check) => check.id === "backup"),
      false,
    );
    const full = await gatherDoctor(ports({ backup: ready({ state: "unset" }) }), { quick: false });
    assert.equal(full.find((check) => check.id === "backup")?.level, "warning");
  });

  it("parses backup age from the custom dump filename", () => {
    assert.equal(
      backupNameTime("hail-20261228T150405Z.dump")?.toISOString(),
      "2026-12-28T15:04:05.000Z",
    );
    assert.equal(backupNameTime("hail-20261228T150405Z.sql"), null);
  });

  it("warns when a webhook-configured repository has only polling deliveries", () => {
    const [check] = judgeEvents([
      {
        state: "seen",
        repo: "octo-org/widgets",
        ageMs: 1,
        via: "poll",
        stale: false,
        webhookExpected: true,
      },
    ]);
    assert.equal(check?.level, "warning");
    assert.match(check?.detail ?? "", /no webhook event/u);
  });

  it("judges webhook and polling staleness only when each is enabled", () => {
    const staleWebhookWithPollingOnly = judgeEvents([
      {
        state: "seen",
        repo: "octo-org/widgets",
        ageMs: 8 * DAY,
        via: "both",
        stale: false,
        webhookAgeMs: 8 * DAY,
        pollAgeMs: 1,
        webhookExpected: false,
        pollingExpected: true,
      },
    ]);
    assert.equal(staleWebhookWithPollingOnly.length, 1);
    assert.equal(staleWebhookWithPollingOnly[0]?.level, "ok");
    assert.match(staleWebhookWithPollingOnly[0]?.detail ?? "", /polling/u);

    const oldPollDisabled = judgeEvents([
      {
        state: "seen",
        repo: "octo-org/widgets",
        ageMs: 8 * DAY,
        via: "both",
        stale: false,
        webhookAgeMs: 1,
        pollAgeMs: 8 * DAY,
        webhookExpected: true,
        pollingExpected: false,
      },
    ]);
    assert.equal(oldPollDisabled[0]?.level, "ok");
    assert.match(oldPollDisabled[0]?.detail ?? "", /webhook/u);
  });

  it("uses only the newest worker stop and newest host janitor sign", () => {
    const old = new Date(0);
    const recent = new Date(1000);
    assert.equal(
      newestWorkerStoppedCleanly([
        { startedAt: old, endedAt: old },
        { startedAt: recent, endedAt: null },
      ]),
      false,
    );
    assert.equal(newestWorkerStoppedCleanly([{ startedAt: recent, endedAt: recent }]), true);
    assert.deepEqual(janitorFromHostSigns([], recent, 100), { state: "never" });
    assert.deepEqual(
      janitorFromHostSigns([{ lastSeenAt: old }, { lastSeenAt: recent }], recent, 100),
      { state: "seen", recent: true },
    );
  });

  it("asks a code host only for what the mode needs, and does not call a grant ok when it was not shown", () => {
    const shadow = needsOf(
      [
        {
          forgeId: "main",
          slug: "octo-org/widgets",
          live: false,
          fixes: true,
          branchUpdates: true,
          merges: true,
          publishChecks: true,
        },
      ],
      "main",
    );
    assert.deepEqual(shadow, ["read"]);
    const live = needsOf(
      [
        {
          forgeId: "main",
          slug: "octo-org/widgets",
          live: true,
          fixes: true,
          branchUpdates: false,
          merges: true,
          publishChecks: true,
        },
      ],
      "main",
    );
    assert.deepEqual(live, ["read", "post", "push", "merge", "checks"]);
    assert.deepEqual(grantsFromToken("reads-only", false), {
      read: true,
      post: false,
      push: false,
      merge: false,
      checks: false,
    });
    assert.deepEqual(grantsFromToken("writes", true), { read: true, push: true, merge: true });
    assert.deepEqual(grantsFromToken("unproven", false), { read: true });
    assert.deepEqual(grantsFromApp(true), { push: true });
    assert.deepEqual(grantsFromApp(false), { push: false, merge: false });
    const warning = judgeForges([
      {
        kind: "look",
        forgeId: "main",
        repo: "octo-org/widgets",
        needs: ["read", "post"],
        signedIn: "yes",
        shown: grantsFromApp(true),
      },
    ]);
    assert.equal(warning[0]?.level, "warning");
    assert.match(warning[0]?.detail ?? "", /post/u);
    assert.equal(warning[0]?.about[1]?.value, "octo-org/widgets");
    assert.doesNotMatch(warning[0]?.detail ?? "", /octo-org/u);
    const denied = judgeForges([
      {
        kind: "look",
        forgeId: "main",
        repo: "octo-org/widgets",
        needs: ["read", "post"],
        signedIn: "yes",
        shown: grantsFromToken("reads-only", false),
      },
    ]);
    assert.equal(denied[0]?.level, "problem");
    const notChecked = judgeForges([
      {
        kind: "look",
        forgeId: "main",
        repo: "octo-org/widgets",
        needs: ["read"],
        signedIn: "unreadable",
        shown: {},
        notChecked: true,
      },
    ]);
    assert.match(notChecked[0]?.detail ?? "", /not checked.*60 second/u);
  });

  it("quotes only the version number of a program", () => {
    const quoted = ["2.1.0 (Some Code)", "some-cli 0.18.3", "v1.2.0-beta.1", "1.2.3\n"];
    assert.deepEqual(quoted.map(quotedVersion), ["2.1.0", "0.18.3", "v1.2.0-beta.1", "1.2.3"]);
    for (const text of ["", "ready", "error 5", `1.${"2".repeat(80)}`])
      assert.equal(quotedVersion(text), null, text);
  });

  it("reports agents, events, secret files, the janitor and notices as one line each", () => {
    assert.equal(judgeAgents([{ kind: "none" }])[0]?.level, "ok");
    assert.equal(judgeAgents([{ kind: "direct", agent: "helper" }])[0]?.level, "warning");
    assert.equal(judgeAgents([{ kind: "missing", agent: "helper" }])[0]?.level, "problem");
    assert.equal(
      judgeAgents([{ kind: "ok", agent: "helper", version: "1.2.3" }])[0]?.detail.includes("1.2.3"),
      true,
    );
    assert.equal(judgeAgents([{ kind: "odd", agent: "helper" }])[0]?.level, "warning");
    assert.equal(judgeEvents([{ state: "no-repo" }])[0]?.level, "ok");
    assert.equal(judgeEvents([{ state: "none", repo: "octo-org/widgets" }])[0]?.level, "warning");
    assert.equal(
      judgeEvents([
        { state: "seen", repo: "octo-org/widgets", ageMs: 60_000, via: "webhook", stale: false },
      ])[0]?.level,
      "ok",
    );
    assert.match(ageOf(60_000), /1 min/u);
    assert.equal(eventVia("poll", "anything"), "poll");
    assert.equal(eventVia("pull_request", "gh:poll:1"), "poll");
    assert.equal(eventVia("pull_request", "delivery-1"), "webhook");
    assert.equal(judgeSecrets([{ state: "none" }])[0]?.level, "ok");
    assert.equal(
      judgeSecrets([{ state: "file", setting: "webhook", stat: "missing", windows: true }])[0]
        ?.level,
      "problem",
    );
    assert.equal(
      judgeSecrets([{ state: "file", setting: "webhook", stat: "owner", windows: true }])[0]?.level,
      "warning",
    );
    assert.equal(
      judgeSecrets([{ state: "file", setting: "webhook", stat: "open", windows: false }])[0]?.level,
      "problem",
    );
    assert.equal(
      judgeSecrets([{ state: "file", setting: "webhook", stat: "owner", windows: false }])[0]
        ?.level,
      "ok",
    );
    assert.equal(
      judgeSecrets([{ state: "file", setting: "webhook", stat: "link", windows: false }])[0]?.level,
      "problem",
    );
    assert.equal(judgeJanitor({ state: "never" }).level, "warning");
    assert.equal(judgeJanitor({ state: "seen", recent: true }).level, "ok");
    assert.equal(judgeJanitor({ state: "hosts", checked: 2, late: 1 }).level, "warning");
    assert.equal(judgeJanitor({ state: "failed" }).level, "problem");
    assert.equal(judgeNotices({ state: "count", open: 2 }).level, "warning");
    assert.match(judgeNotices({ state: "count", open: 2 }).detail, /2 open notices/u);
    assert.equal(judgeNotices({ state: "count", open: 0 }).level, "ok");
  });

  it("turns a failed read into a problem line and drops the error text", async () => {
    const checks = await gatherDoctor(
      ports({
        database: () => Promise.reject(new Error(MARKER)),
      }),
      { quick: false },
    );
    const database = checks.find((check) => check.id === "database");
    assert.equal(database?.level, "problem");
    assert.equal(database?.detail, "could not be read");
    assert.equal(formatDoctor(checks, true).includes(MARKER), false);
    assert.equal(doctorExit(checks), 1);
    assert.equal(doctorExit([judgeDatabase({ state: "current" })]), 0);
  });

  it("does not call the later reads for --quick", async () => {
    let later = 0;
    const bump = (): Promise<never> => {
      later += 1;
      return Promise.reject(new Error("later"));
    };
    const checks = await gatherDoctor(
      ports({
        forges: bump,
        agents: bump,
        secrets: bump,
        events: ready([{ state: "no-repo" }]),
        janitor: bump,
        notices: bump,
      }),
      { quick: true },
    );
    assert.equal(later, 0);
    assert.deepEqual(
      checks.map((check) => check.id),
      [...QUICK_IDS],
    );
    assert.equal(doctorExit(checks), 0);
  });
});

describe("hail doctor", () => {
  it("exits 1 on a problem, prints no secret, and does not throw", async () => {
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: `postgres://hail:${MARKER}@db.example.test/hail` },
      connectDb: () => {
        throw new Error(MARKER);
      },
    });
    const code = await runCli(["doctor", "--json"], context);
    assert.equal(code, EXIT_FAILURE);
    const body = JSON.parse(out()) as { checks: { id: string; level: string }[] };
    assert.ok(body.checks.some((check) => check.level === "problem"));
    assert.equal(`${out()}${err()}`.includes(MARKER), false);
    assert.equal(err(), "");
  });

  it("checks only the alive lines with --quick and does not call the code host", async () => {
    let called = false;
    const { context, out } = testContext({
      env: { HAIL_CONFIG: stringify(minimal()) },
      fetch: () => {
        called = true;
        return Promise.reject(new Error("network"));
      },
    });
    const code = await runCli(["doctor", "--quick"], context);
    assert.equal(called, false);
    const ids = out()
      .trim()
      .split("\n")
      .map((line) => /^\S+\s+(\S+)/u.exec(line)?.[1]);
    assert.deepEqual(ids, [...QUICK_IDS]);
    assert.ok(code === EXIT_OK || code === EXIT_FAILURE);
  });
});
