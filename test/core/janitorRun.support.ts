// A real directory layout plus an in-memory ledger for janitor executor tests.
import * as fs from "node:fs/promises";
import path from "node:path";

import type {
  JanitorDeps,
  LeaseReader,
  LostRunMarker,
  OpenRunReader,
} from "../../src/core/janitorRun.js";
import { ensureManagedRoot } from "../../src/core/janitorScan.js";
import type { JanitorPolicy } from "../../src/core/janitorTypes.js";
import { DEFAULT_JANITOR_POLICY } from "../../src/core/janitorTypes.js";
import type { OwnerRef, ResourceRecord } from "../../src/core/resources.js";
import { ownerKey } from "../../src/core/resources.js";
import { MemoryResourceStore } from "../fakes/resourceStore.js";
import type { TempRoot } from "../util/fsRemove.support.js";

export const HOST = "worker-a";
export const INSTALLATION = "installation-a";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** One recorded log event. */
export interface Logged {
  readonly name: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Leases a test switches on and off. */
export class FakeLeases implements LeaseReader {
  readonly live = new Set<string>();
  failing = false;
  /** How many times the janitor asked. */
  calls = 0;
  set(...owners: OwnerRef[]): void {
    for (const owner of owners) this.live.add(ownerKey(owner));
  }
  liveOwners(owners: readonly OwnerRef[]): Promise<readonly OwnerRef[]> {
    this.calls += 1;
    if (this.failing) return Promise.reject(new Error("lease table unreachable"));
    return Promise.resolve(owners.filter((owner) => this.live.has(ownerKey(owner))));
  }
}

/** Runs a test declares abandoned; ending one takes its lease away. */
export class FakeRuns implements LostRunMarker, OpenRunReader {
  readonly abandoned = new Set<string>();
  failing = false;
  readonly asked: number[] = [];
  /** Runs of open pull requests, with the pull request of each. */
  readonly open = new Map<string, string>();
  constructor(private readonly leases: FakeLeases) {}
  openRuns(runIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (this.failing) return Promise.reject(new Error("run table unreachable"));
    return Promise.resolve(new Map([...this.open].filter(([id]) => runIds.includes(id))));
  }
  markLost(staleSeconds: number): Promise<readonly string[]> {
    this.asked.push(staleSeconds);
    if (this.failing) return Promise.reject(new Error("run table unreachable"));
    const ended = [...this.abandoned];
    this.abandoned.clear();
    for (const id of ended) this.leases.live.delete(ownerKey({ kind: "run", id }));
    return Promise.resolve(ended);
  }
}

/** Everything one executor test needs. */
export interface World {
  readonly base: string;
  readonly work: string;
  readonly cache: string;
  readonly transcripts: string;
  readonly store: MemoryResourceStore;
  readonly leases: FakeLeases;
  readonly runs: FakeRuns;
  readonly events: Logged[];
  /** Moves the janitor's and the ledger's clock forward. */
  advance(ms: number): void;
  now(): Date;
  deps(
    overrides?: Partial<Omit<JanitorDeps, "policy">> & { policy?: Partial<JanitorPolicy> },
  ): JanitorDeps;
  /** Registers a workspace row and creates its directory with one file of `bytes`. */
  workspace(
    name: string,
    owner: OwnerRef,
    bytes?: number,
    dependsOn?: string,
  ): Promise<ResourceRecord>;
  /** Removes the whole layout; call at the end of every test. */
  destroy(): Promise<void>;
}

export async function makeWorld(temp: TempRoot): Promise<World> {
  const base = await temp.dir("world");
  const work = path.join(base, "work");
  const cache = path.join(base, "cache");
  const transcripts = path.join(base, "transcripts");
  await ensureManagedRoot({ role: "work", path: work }, INSTALLATION);
  await ensureManagedRoot({ role: "cache", path: cache }, INSTALLATION);
  await ensureManagedRoot({ role: "transcripts", path: transcripts }, INSTALLATION);
  let skew = 0;
  const now = (): Date => new Date(Date.now() + skew);
  const store = new MemoryResourceStore(now);
  const leases = new FakeLeases();
  const runs = new FakeRuns(leases);
  const events: Logged[] = [];
  return {
    base,
    work,
    cache,
    transcripts,
    store,
    leases,
    runs,
    events,
    advance: (ms) => {
      skew += ms;
    },
    now,
    deps: (overrides = {}) => ({
      store,
      leases,
      runs,
      host: HOST,
      installation: INSTALLATION,
      lockStore: () => Promise.resolve(() => Promise.resolve()),
      roots: [
        { role: "work", path: work },
        { role: "cache", path: cache },
        { role: "transcripts", path: transcripts },
      ],
      log: { event: (name, fields = {}) => events.push({ name, fields }) },
      now,
      readDisk: () => Promise.resolve({ totalBytes: 10 ** 12, freeBytes: 10 ** 11 }),
      ...overrides,
      policy: { ...DEFAULT_JANITOR_POLICY, ...overrides.policy },
    }),
    workspace: async (name, owner, bytes = 100, dependsOn) => {
      const locator = path.join(work, name);
      const row = await store.register({
        ...{ kind: "workspace", locator, host: HOST, owner },
        ...(dependsOn === undefined ? {} : { dependsOn }),
      });
      await fs.mkdir(locator, { recursive: true });
      await fs.writeFile(path.join(locator, "file.txt"), "x".repeat(bytes));
      return row;
    },
    destroy: () => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }),
  };
}

/** `status reason target-basename` for each item of a report, sorted. */
export function outcome(report: {
  items: readonly { status: string; action: { reason: string; type: string } & object }[];
}): string[] {
  return report.items
    .map((item) => {
      const action = item.action as { path?: string; locator?: string; reason: string };
      return `${item.status} ${action.reason} ${path.basename(action.path ?? action.locator ?? "")}`;
    })
    .sort();
}
