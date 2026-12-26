// Builders for janitor planning tests. Everything is invented.
import path from "node:path";

import type {
  JanitorInput,
  JanitorPlan,
  JanitorPolicy,
  RootEntry,
  RootListing,
  RootRole,
} from "../../src/core/janitorTypes.js";
import { DEFAULT_JANITOR_POLICY } from "../../src/core/janitorTypes.js";
import type { OwnerRef, ResourceRecord } from "../../src/core/resources.js";
import { ownerKey } from "../../src/core/resources.js";

export const NOW = new Date("2031-03-04T12:00:00Z");
export const HOST = "worker-a";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const MB = 1024 * 1024;

/** Absolute on every platform (gains a drive letter on Windows). */
export const WORK = path.resolve("/srv/hail/work");
export const CACHE = path.resolve("/srv/hail/cache");
export const DEPS = path.resolve("/srv/hail/deps");
export const TRANSCRIPTS = path.resolve("/srv/hail/transcripts");
export const LOGS = path.resolve("/srv/hail/logs");

export const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
export const ahead = (ms: number): Date => new Date(NOW.getTime() + ms);
export const job = (id: string, lease?: string): OwnerRef =>
  lease === undefined ? { kind: "job", id } : { kind: "job", id, lease };
export const thread = (id = "octo-org/widgets#7"): OwnerRef => ({ kind: "thread", id });
export const THIS_HOST: OwnerRef = { kind: "host", id: HOST };

let nextId = 1;

/** A ledger row with sensible defaults: an hour old, active, expiring tomorrow. */
export function row(overrides: Partial<ResourceRecord> = {}): ResourceRecord {
  const id = overrides.id ?? String(nextId++);
  return {
    id,
    kind: "workspace",
    locator: path.join(WORK, `ws-${id}`),
    host: HOST,
    owner: job("1"),
    holder: null,
    dependsOn: null,
    state: "active",
    version: 1,
    sizeBytes: null,
    createdAt: ago(HOUR),
    expiresAt: ahead(DAY),
    lastUsedAt: ago(HOUR),
    updatedAt: ago(HOUR),
    releasedAt: null,
    attempts: 0,
    error: null,
    meta: {},
    ...overrides,
  };
}

/** An on-disk entry: complete, a directory, a day old unless told otherwise. */
export function entry(target: string, overrides: Partial<RootEntry> = {}): RootEntry {
  return {
    path: target,
    type: "dir",
    exists: true,
    bytes: MB,
    newestMtimeMs: ago(DAY).getTime(),
    complete: true,
    ...overrides,
  };
}

/** A readable, marked root. */
export function listing(
  role: RootRole,
  entries: readonly RootEntry[] = [],
  overrides: Partial<RootListing> = {},
): RootListing {
  const root = { work: WORK, cache: CACHE, deps: DEPS, transcripts: TRANSCRIPTS, logs: LOGS }[role];
  return {
    role,
    path: root,
    readable: true,
    managed: true,
    totalBytes: entries.reduce((sum, item) => sum + item.bytes, 0),
    entries,
    ...overrides,
  };
}

export function policy(overrides: Partial<JanitorPolicy> = {}): JanitorPolicy {
  return { ...DEFAULT_JANITOR_POLICY, ...overrides };
}

/** Planning input with nothing in it; `live` lists the owners holding a lease. */
export function input(
  overrides: Partial<Omit<JanitorInput, "owners">> & { live?: readonly OwnerRef[] } = {},
): JanitorInput {
  const { live, ...rest } = overrides;
  return {
    now: NOW,
    hostClock: NOW,
    host: HOST,
    resources: [],
    openRuns: new Map(),
    owners: { readable: true, live: new Set((live ?? []).map(ownerKey)) },
    hosts: [],
    measured: new Map(),
    roots: [],
    disk: { totalBytes: 500 * 1024 * MB, freeBytes: 400 * 1024 * MB },
    policy: DEFAULT_JANITOR_POLICY,
    ...rest,
  };
}

/** `id:reason` for every release in the plan, in order. */
export function releases(plan: JanitorPlan): string[] {
  return plan.actions.flatMap((action) =>
    action.type === "release" ? [`${action.resourceId}:${action.reason}`] : [],
  );
}

/** `basename:reason` for every untracked path removal in the plan. */
export function removals(plan: JanitorPlan): string[] {
  return plan.actions.flatMap((action) =>
    action.type === "remove-path" ? [`${path.basename(action.path)}:${action.reason}`] : [],
  );
}

export function warningCodes(plan: JanitorPlan): string[] {
  return plan.warnings.map((warning) => warning.code);
}
