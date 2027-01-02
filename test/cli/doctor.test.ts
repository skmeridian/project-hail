import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { stringify } from "yaml";

import { plainVersion } from "../../src/cli/buildVersion.js";
import {
  QUICK_IDS,
  backupNameTime,
  judgeBackupCopy,
  readBackupCopyRecord,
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
  judgeEventArrivals,
  judgeClockSkew,
  judgeForges,
  judgeJanitor,
  judgeMemory,
  judgeNotices,
  judgeSecrets,
  judgeWorker,
  judgeWork,
  judgeStuck,
  judgeQuickSettings,
  needsOf,
} from "../../src/cli/doctor.js";
import { gatherDoctor } from "../../src/cli/doctorGather.js";
import { readCopyState } from "../../deploy/systemd/backup-copy.mjs";
import type { DoctorPorts } from "../../src/cli/doctorGather.js";
import {
  eventVia,
  janitorFromHostSigns,
  newestWorkerStoppedCleanly,
} from "../../src/cli/doctorRead.js";
import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { minimal } from "../config/fixtures.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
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
    stuck: ready(judgeStuck([], DAY, new Date(0))),
    quickSettings: ready({ pausedRoles: [], killSwitch: false }),
    forges: ready([{ kind: "none" }]),
    agents: ready([{ kind: "none" }]),
    events: ready([{ state: "no-repo" }]),
    eventArrivals: ready([]),
    clockSkew: ready([]),
    secrets: ready([{ state: "none" }]),
    janitor: ready({ state: "seen", recent: true }),
    notices: ready({ state: "count", open: 0 }),
    backupCopy: ready({ state: "unset" }),
    ...over,
  };
}

describe("doctor judgements", () => {
  it("alerts only for live, unfinished work with nobody acting and no future look", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    const entry = (
      name: string,
      changes: Partial<Parameters<typeof judgeStuck>[0][number]> = {},
    ) => ({
      name,
      live: true,
      stuck: false,
      who: "nobody",
      since: new Date(now.getTime() - DAY - 1),
      over: false,
      notNow: false,
      nextLookAt: null,
      ...changes,
    });
    assert.equal(judgeStuck([entry("old")], DAY, now)?.level, "problem");
    const lost = entry("lost", { stuck: true, who: "operator" });
    assert.equal(judgeStuck([lost], DAY, now)?.level, "problem");
    assert.equal(
      judgeStuck([entry("edge", { since: new Date(now.getTime() - DAY) })], DAY, now)?.level,
      "ok",
    );
    assert.equal(
      judgeStuck(
        [
          entry("person", { who: "maintainer" }),
          entry("not-now", { notNow: true }),
          entry("future", { nextLookAt: new Date(now.getTime() + 1) }),
          entry("unknown-age", { since: null }),
          entry("closed", { over: true }),
          entry("shadow", { live: false }),
        ],
        DAY,
        now,
      )?.level,
      "ok",
    );
    assert.equal(judgeStuck([entry("old")], 0, now), null);
  });

  it("lists every stuck thread up to five, oldest first, and names more in about", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    const entries = Array.from({ length: 6 }, (_, index) => ({
      name: `octo-org/widgets#${index + 1}`,
      live: true,
      stuck: false,
      who: "nobody",
      since: new Date(now.getTime() - (index + 2) * DAY),
      over: false,
      notNow: false,
      nextLookAt: null,
    }));
    const check = judgeStuck(entries, DAY, now);
    assert.equal(check?.level, "problem");
    assert.match(check?.detail ?? "", /^6 pull request\(s\)/u);
    assert.match(check?.detail ?? "", /#6/u);
    assert.doesNotMatch(check?.detail ?? "", /#1 \(/u);
    assert.equal(check?.about.length, 6);
    assert.equal(check?.about[0]?.value, "octo-org/widgets#6");
    assert.equal(judgeStuck(entries.slice(0, 5), DAY, now)?.about.length, 5);
  });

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

  it("judges event arrival per host without repository or secret text", () => {
    const checks = judgeEventArrivals(
      [
        {
          state: "record",
          forgeId: "github",
          lookedAtAgeMs: 1000,
          result: "ok",
          failed: 0,
          lost: 0,
          newestGoodAt: new Date("2026-12-29T12:00:00Z"),
        },
        {
          state: "record",
          forgeId: "other",
          lookedAtAgeMs: 1000,
          result: "quiet",
          failed: 0,
          lost: 0,
          newestGoodAt: null,
        },
        {
          state: "record",
          forgeId: "forge-secret",
          lookedAtAgeMs: 1000,
          result: "failing",
          failed: 3,
          lost: 0,
          newestGoodAt: null,
        },
        {
          state: "record",
          forgeId: "github",
          lookedAtAgeMs: 1000,
          result: "lost",
          failed: 0,
          lost: 2,
          newestGoodAt: null,
        },
        { state: "unread", forgeId: "github" },
        { state: "missing", forgeId: "github" },
        {
          state: "record",
          forgeId: "github",
          lookedAtAgeMs: 3_600_001,
          result: "ok",
          failed: 0,
          lost: 0,
          newestGoodAt: null,
        },
      ],
      true,
    );
    assert.deepEqual(
      checks.map((check) => check.level),
      ["ok", "ok", "problem", "problem", "warning", "warning", "warning"],
    );
    assert.match(checks[0]?.detail ?? "", /2026-12-29T12:00:00/u);
    assert.match(checks[1]?.detail ?? "", /no event in the last two hours/u);
    assert.doesNotMatch(formatDoctor(checks, false), /octo-org|widgets|secret-value/u);
    assert.equal(doctorExit(checks), 1);
    assert.equal(judgeEventArrivals([{ state: "missing", forgeId: "github" }], false).length, 0);
    assert.equal(
      doctorExit(judgeEventArrivals([{ state: "unread", forgeId: "github" }], false)),
      0,
    );
  });

  it("asks whether events arrive in a quick run too, for the watcher", async () => {
    const lost = { result: "lost", failed: 0, lost: 2, newestGoodAt: null } as const;
    const facts = { state: "record", forgeId: "github", lookedAtAgeMs: 1000, ...lost } as const;
    for (const quick of [true, false]) {
      const checks = await gatherDoctor(ports({ eventArrivals: ready([facts]) }), { quick });
      assert.equal(checks.find(({ id }) => id === "arrival")?.level, "problem");
    }
  });

  it("reports clock skew in both directions, with strict 60 second and five minute limits", () => {
    const checks = judgeClockSkew([
      { forgeId: "a", differenceMs: 60_000 },
      { forgeId: "b", differenceMs: 60_001 },
      { forgeId: "c", differenceMs: -300_000 },
      { forgeId: "d", differenceMs: 300_001 },
    ]);
    assert.deepEqual(
      checks.map((check) => check.level),
      ["warning", "warning", "problem"],
    );
    assert.match(checks[0]?.detail ?? "", /ahead/u);
    assert.match(checks[1]?.detail ?? "", /behind/u);
    assert.match(checks[0]?.detail ?? "", /timedatectl/u);
    assert.doesNotMatch(formatDoctor(checks, false), /octo-org|widgets|secret-value/u);
    assert.equal(doctorExit(checks), 1);
  });

  it("keeps the JSON check keys stable for event and clock lines", () => {
    const json = JSON.parse(
      formatDoctor(
        [
          ...judgeEventArrivals(
            [
              {
                state: "record",
                forgeId: "github",
                lookedAtAgeMs: 0,
                result: "quiet",
                failed: 0,
                lost: 0,
                newestGoodAt: null,
              },
            ],
            true,
          ),
          ...judgeClockSkew([{ forgeId: "github", differenceMs: 61_000 }]),
        ],
        true,
      ),
    ) as {
      checks: {
        id: string;
        level: string;
        detail: string;
        about: { kind: string; value: string }[];
      }[];
    };
    assert.deepEqual(
      json.checks.map((check) => check.id),
      ["arrival", "clock"],
    );
    assert.deepEqual(Object.keys(json.checks[0] ?? {}).sort(), ["about", "detail", "id", "level"]);
    assert.deepEqual(json.checks[0]?.about, [{ kind: "forge", value: "github" }]);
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
    assert.equal(full.find((check) => check.id === "stuck")?.level, "ok");
  });

  it("checks the encrypted copy in quick runs and reads the backup script's state format", async () => {
    const savedByScript = JSON.stringify({
      version: 1,
      dump: "hail-20261230T110000Z.dump",
      copiedAt: "2026-12-30T11:10:00.000Z",
      bytes: 123,
      signInEnds: "2027-12-30T00:00:00.000Z",
    });
    assert.deepEqual(readBackupCopyRecord(savedByScript), readCopyState(savedByScript));
    assert.equal(readBackupCopyRecord("{bad"), null);
    assert.equal(judgeBackupCopy({ state: "missing" }).detail, "no copy was recorded");
    assert.equal(judgeBackupCopy({ state: "no-directory" }).level, "problem");
    assert.equal(judgeBackupCopy({ state: "unset" }).level, "warning");
    const ok = {
      state: "seen" as const,
      copiedAgeMs: 0,
      dumpAgeMs: DAY,
      signInRemainingMs: 31 * DAY,
    };
    assert.equal(judgeBackupCopy(ok).level, "ok");
    assert.equal(judgeBackupCopy({ ...ok, copiedAgeMs: -1 }).level, "problem");
    assert.equal(judgeBackupCopy({ ...ok, dumpAgeMs: 27 * DAY }).level, "problem");
    assert.equal(judgeBackupCopy({ ...ok, signInRemainingMs: 0 }).level, "problem");
    assert.equal(judgeBackupCopy({ ...ok, signInRemainingMs: 30 * DAY }).level, "warning");
    const quick = await gatherDoctor(ports({ backupCopy: ready({ state: "missing" }) }), {
      quick: true,
    });
    assert.equal(quick.find((check) => check.id === "backup-copy")?.level, "problem");
    const absent = await gatherDoctor(ports({ backupCopy: ready({ state: "unset" }) }), {
      quick: true,
    });
    assert.equal(
      absent.some((check) => check.id === "backup-copy"),
      false,
    );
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
        { lastSeenAt: old, endedAt: old },
        { lastSeenAt: recent, endedAt: null },
      ]),
      false,
    );
    assert.equal(newestWorkerStoppedCleanly([{ lastSeenAt: recent, endedAt: recent }]), true);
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
    const appUses = { read: true, post: false, "git-push": true, write: false, checks: false };
    assert.deepEqual(grantsFromApp(appUses), {
      read: true,
      post: false,
      push: true,
      merge: false,
      checks: false,
    });
    assert.deepEqual(grantsFromApp(null), {});
    const warning = judgeForges([
      {
        kind: "look",
        forgeId: "main",
        repo: "octo-org/widgets",
        needs: ["read", "post"],
        signedIn: "yes",
        shown: grantsFromToken("unproven", false),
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
  it("reads the configured copy record through the command file port", async () => {
    const record = JSON.stringify({
      version: 1,
      dump: "hail-20260101T000000Z.dump",
      copiedAt: "2026-01-01T00:00:00.000Z",
      bytes: 123,
      signInEnds: "2027-01-01T00:00:00.000Z",
    });
    const { context, out } = testContext({
      env: {
        HAIL_CONFIG: stringify(minimal()),
        HAIL_BACKUP_DIR: "/var/backups/hail",
        HAIL_BACKUP_COPY_URL: "https://examplestore.invalid/nightly",
      },
      files: new FakeConfigFiles({ [path.join("/var/backups/hail", "copy-state.json")]: record }),
    });
    await runCli(["doctor", "--quick", "--json"], context);
    const body = JSON.parse(out()) as { checks: { id: string; level: string; detail: string }[] };
    const check = body.checks.find((item) => item.id === "backup-copy");
    assert.equal(check?.level, "ok");
    assert.equal(check?.detail, "the second backup copy is recent");
    assert.equal(out().includes("/var/backups/hail"), false);
    assert.equal(out().includes("examplestore"), false);
  });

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
    // This configuration has an App with webhooks.
    assert.deepEqual(
      ids,
      QUICK_IDS.flatMap((id) => (id === "memory" ? [id, "arrival"] : [id])),
    );
    assert.ok(code === EXIT_OK || code === EXIT_FAILURE);
  });
});
