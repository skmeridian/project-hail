import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { METRIC_CATALOGUE, REJECTED_METRIC } from "../../src/observability/catalogue.js";
import { formatAge, formatBytes, formatStatus } from "../../src/observability/formatStatus.js";
import { renderPrometheus } from "../../src/observability/prometheus.js";
import { MetricRegistry } from "../../src/observability/registry.js";
import { applySnapshot, readSnapshot, snapshotGauges } from "../../src/observability/snapshot.js";
import type { SnapshotQueryRunner, StatusSnapshot } from "../../src/observability/snapshot.js";
import { snapshotQueries } from "../../src/observability/snapshotQueries.js";
import { MemoryLogger } from "../fakes/logger.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");

/** Answers each query by the table it reads; a table mapped to an Error fails. */
function runnerOf(tables: Record<string, readonly unknown[] | Error>): {
  runner: SnapshotQueryRunner;
  seen: { text: string; values: readonly unknown[] }[];
} {
  const seen: { text: string; values: readonly unknown[] }[] = [];
  return {
    seen,
    runner: {
      query: (text, values) => {
        seen.push({ text, values });
        const isLease = text.includes("coalesce(heartbeat_at");
        const table = isLease ? "lease" : (/FROM ([a-z_]+)/u.exec(text)?.[1] ?? "");
        const answer = tables[table] ?? [];
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    },
  };
}

const FULL = {
  // Counts and ages as strings, the way a Postgres driver returns bigint and numeric.
  job: [
    { kind: "run.fixer", queued: "3", claimed: "1", oldest_age_seconds: "125.4" },
    { kind: "run.merge", queued: 0, claimed: 2, oldest_age_seconds: null },
    { kind: 7, queued: "1", claimed: "0", oldest_age_seconds: null },
    "not a row",
  ],
  lease: [{ oldest_age_seconds: "42.0004" }],
  thread_wait: [{ reason: "checks-pending", threads: "4" }],
  breaker: [{ scope: "runner", reason: "usage-exhausted", open: "1" }],
  resource: [
    { kind: "workspace", state: "active", resources: "2" },
    { kind: "tempdir", state: "releasing", resources: "-1" },
  ],
};

async function fullSnapshot(): Promise<StatusSnapshot> {
  return readSnapshot({
    runner: runnerOf(FULL).runner,
    now: () => NOW,
    diskFreeBytes: () => Promise.resolve(1.5 * 1024 ** 3),
  });
}

describe("snapshotQueries", () => {
  it("builds read-only parameterised statements with now as a parameter", () => {
    const all = snapshotQueries(NOW);
    const queries: readonly { text: string; values: readonly unknown[] }[] = [
      all.queue,
      all.lease,
      all.parked,
      all.breakers,
      all.resources,
    ];
    assert.equal(queries.length, 5);
    for (const query of queries) {
      assert.match(query.text, /^SELECT /u);
      assert.doesNotMatch(query.text, /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b|;/iu);
      assert.ok(!query.text.includes("2026"), "the time must be a parameter");
      assert.deepEqual(query.values, query.text.includes("$1") ? [NOW] : []);
    }
  });

  it("uses the given table names and refuses anything that is not an identifier", () => {
    const tables = {
      job: "hail_job",
      wait: "hail_wait",
      breaker: "hail_breaker",
      resource: "hail_resource",
    };
    assert.match(snapshotQueries(NOW, tables).queue.text, /FROM hail_job\n/u);
    for (const bad of ["job; DROP TABLE job", "Job", "job x", "", '"job"', "public.job"]) {
      assert.throws(() => snapshotQueries(NOW, { ...tables, job: bad }), /plain identifiers/u, bad);
    }
  });
});

describe("readSnapshot", () => {
  it("maps driver rows, converts numeric strings and skips rows of the wrong shape", async () => {
    assert.deepEqual(await fullSnapshot(), {
      takenAt: NOW,
      queue: [
        { kind: "run.fixer", queued: 3, claimed: 1, oldestAgeSeconds: 125.4 },
        { kind: "run.merge", queued: 0, claimed: 2, oldestAgeSeconds: null },
      ],
      oldestLeaseAgeSeconds: 42,
      parked: [{ reason: "checks-pending", threads: 4 }],
      breakers: [{ scope: "runner", reason: "usage-exhausted", open: 1 }],
      resources: [{ kind: "workspace", state: "active", resources: 2 }],
      diskFreeBytes: 1.5 * 1024 ** 3,
      unreadable: [],
    });
  });

  it("keeps reading when a section fails, and logs only the section and error type", async () => {
    const log = new MemoryLogger();
    const { runner, seen } = runnerOf({
      ...FULL,
      breaker: new TypeError("relation missing; driver detail that must not be logged"),
    });
    const snapshot = await readSnapshot({
      runner,
      now: () => NOW,
      log,
      diskFreeBytes: () => Promise.reject(new Error("no such volume")),
    });
    assert.equal(seen.length, 5);
    assert.equal(snapshot.breakers, null);
    assert.deepEqual(snapshot.unreadable, ["breakers"]);
    assert.equal(snapshot.resources?.length, 1);
    assert.equal(snapshot.diskFreeBytes, null);
    assert.deepEqual(log.events, [
      { name: "snapshot.section.failed", fields: { section: "breakers", error_type: "TypeError" } },
    ]);
  });

  it("distinguishes an empty installation from an unreadable one", async () => {
    const empty = await readSnapshot({ runner: runnerOf({}).runner, now: () => NOW });
    assert.deepEqual(empty.queue, []);
    assert.equal(empty.oldestLeaseAgeSeconds, null);
    assert.deepEqual(empty.unreadable, []);
    assert.equal(empty.diskFreeBytes, null);
  });
});

describe("snapshotGauges and applySnapshot", () => {
  const registryOf = (): MetricRegistry =>
    new MetricRegistry({
      definitions: METRIC_CATALOGUE,
      now: () => NOW,
      rejectedMetric: REJECTED_METRIC,
    });

  it("only uses gauges from the catalogue, with their declared labels", async () => {
    for (const gauge of snapshotGauges(await fullSnapshot())) {
      const definition = METRIC_CATALOGUE.find((entry) => entry.name === gauge.name);
      assert.equal(definition?.type, "gauge", gauge.name);
      for (const point of gauge.points) {
        assert.deepEqual(Object.keys(point.labels), [...(definition?.labels ?? [])], gauge.name);
      }
    }
  });

  it("writes the gauges into a registry without a single refusal", async () => {
    const registry = registryOf();
    applySnapshot(registry, await fullSnapshot());
    const text = renderPrometheus(registry.collect());
    for (const line of [
      'hail_queue_depth{kind="run.fixer",state="queued"} 3',
      'hail_queue_depth{kind="run.merge",state="claimed"} 2',
      'hail_queue_oldest_age_seconds{kind="run.fixer"} 125.4',
      'hail_queue_oldest_age_seconds{kind="run.merge"} 0',
      "hail_queue_oldest_lease_age_seconds 42",
      'hail_parked_threads{reason="checks-pending"} 4',
      'hail_breakers_open{scope="runner",reason="usage-exhausted"} 1',
      'hail_resources{kind="workspace",state="active"} 2',
      "hail_disk_free_bytes 1610612736",
    ]) {
      assert.ok(text.includes(`\n${line}\n`), line);
    }
    assert.equal(registry.rejections().size, 0);
  });

  it("removes series whose rows are gone but leaves an unreadable section untouched", async () => {
    const registry = registryOf();
    applySnapshot(registry, await fullSnapshot());
    const later = await readSnapshot({
      runner: runnerOf({ thread_wait: new Error("down") }).runner,
      now: () => NOW,
    });
    applySnapshot(registry, later);
    const text = renderPrometheus(registry.collect());
    assert.ok(!text.includes("hail_queue_depth{"));
    assert.ok(!text.includes("hail_breakers_open{"));
    assert.ok(text.includes('hail_parked_threads{reason="checks-pending"} 4'));
    assert.ok(text.includes("hail_queue_oldest_lease_age_seconds 0"));
    assert.ok(text.includes("hail_disk_free_bytes 1610612736"));
  });
});

describe("formatStatus", () => {
  it("prints every section as an aligned table", async () => {
    assert.equal(
      formatStatus(await fullSnapshot()),
      [
        "Hail status at 2026-01-01T00:00:00.000Z",
        "",
        "Queue",
        "  kind       queued  claimed  oldest due",
        "  run.fixer       3        1       2m 5s",
        "  run.merge       0        2           -",
        "",
        "Oldest lease heartbeat: 42s ago",
        "",
        "Parked threads",
        "  reason          threads",
        "  checks-pending        4",
        "",
        "Open breakers",
        "  scope   reason           open",
        "  runner  usage-exhausted     1",
        "",
        "Resources not yet released",
        "  kind       state   count",
        "  workspace  active      2",
        "",
        "Disk free: 1.5 GiB",
        "",
      ].join("\n"),
    );
  });

  it("says empty for empty and unavailable for unreadable, never one for the other", async () => {
    const snapshot = await readSnapshot({
      runner: runnerOf({ job: new Error("down"), lease: new Error("down") }).runner,
      now: () => NOW,
    });
    assert.equal(
      formatStatus(snapshot),
      [
        "Hail status at 2026-01-01T00:00:00.000Z",
        "",
        "Queue",
        "  unavailable (could not be read)",
        "",
        "Oldest lease heartbeat: unavailable (could not be read)",
        "",
        "Parked threads",
        "  none",
        "",
        "Open breakers",
        "  none",
        "",
        "Resources not yet released",
        "  none",
        "",
        "Disk free: not measured",
        "",
      ].join("\n"),
    );
    const empty = await readSnapshot({ runner: runnerOf({}).runner, now: () => NOW });
    assert.match(
      formatStatus(empty),
      /Queue\n {2}empty\n\nOldest lease heartbeat: nothing claimed\n/u,
    );
  });

  it("formats ages and sizes", () => {
    assert.deepEqual([0, 59.9, 60, 3725, 90_000, -5].map(formatAge), [
      "0s",
      "59s",
      "1m 0s",
      "1h 2m",
      "1d 1h",
      "0s",
    ]);
    assert.deepEqual([0, 1023, 1024, 5 * 1024 ** 2, 3 * 1024 ** 4 * 1024].map(formatBytes), [
      "0 B",
      "1023 B",
      "1.0 KiB",
      "5.0 MiB",
      "3072.0 TiB",
    ]);
  });
});
