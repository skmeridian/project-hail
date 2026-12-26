/**
 * Data shapes for the janitor's decision: what it is told (ledger rows, live
 * leases, what is on disk, free space, policy) and what it answers (a list of
 * actions). No IO and no logic here.
 */
import type { DiskSpace, EntryType } from "../util/diskSpace.js";
import type { HostRecord, ResourceKind, ResourceRecord } from "./resources.js";

/**
 * A marker file with this name must exist directly inside a directory, and
 * name this installation, before the janitor will delete untracked things
 * from it. It is what makes a mistyped root (a home directory, a source
 * checkout) harmless: without the marker, the janitor removes only what the
 * ledger names, and under another installation's marker nothing at all.
 */
export const ROOT_MARKER = ".hail-root";

/** Limits for one prunable category. `null` disables that limit. */
export interface PruneLimits {
  readonly maxAgeMs: number | null;
  readonly maxTotalBytes: number | null;
  /**
   * Cap for one file. A finished file over the cap is removed whatever its
   * age: writers cap their own output, so an oversized file means a writer
   * escaped its cap, and one runaway file must not eat the whole budget.
   */
  readonly maxFileBytes: number | null;
}

/** Limits for a shared store: evicted when idle, and least recently used first when over quota. */
export interface StoreLimits {
  readonly maxIdleMs: number | null;
  readonly maxTotalBytes: number | null;
}

/** Everything the janitor's decision can be tuned by. All durations in ms. */
export interface JanitorPolicy {
  /**
   * How old a resource must be before a missing owner lease condemns it.
   * Covers the moment between reading the ledger and reading the leases.
   */
  readonly ownerGoneGraceMs: number;
  /**
   * An agent run is ended as lost when both its heartbeat and the job claim it
   * was started under have been silent for this long. At least the job lease.
   */
  readonly runLostAfterMs: number;
  /** How long an untracked entry must have been untouched before it is swept. */
  readonly orphanGraceMs: number;
  /**
   * How long a `releasing` row is left alone before another janitor takes the
   * removal over; doubles with each failed attempt.
   */
  readonly releaseRetryMs: number;
  /** A host silent for this long is treated as gone; its rows are forgotten. */
  readonly hostGoneAfterMs: number;
  readonly transcripts: PruneLimits;
  /** Log files; the newest `keepNewest` are never pruned (one may be open). */
  readonly logs: PruneLimits & { readonly keepNewest: number };
  /** The shared git object cache. */
  readonly cache: StoreLimits;
  /** The shared dependency store that ephemeral workspaces borrow from. */
  readonly depStore: StoreLimits;
  readonly disk: {
    /** Budget for everything under the managed roots together. */
    readonly maxBytes: number | null;
    /** Agent jobs are refused while the file system has less free space than this. */
    readonly minFreeBytes: number | null;
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Twice as long as the workers of a host wait between two cleaning passes: how much later than its last known sign of life a host may still have lived. */
const SIGN_SLACK_MS = 30 * MINUTE;

/**
 * How long a host must have been silent before a person may give it up.
 *
 * Invariant: longer than the orphan grace period, counted from its last sign
 * of life. What it left is an ordinary leftover as soon as it is given up, so
 * a host that is only cut off gets the time any leftover gets.
 */
export function hostSilentMs(policy: { readonly orphanGraceMs: number }): number {
  return policy.orphanGraceMs + SIGN_SLACK_MS;
}

/** Conservative defaults: nothing young is touched, nothing lives for ever. */
export const DEFAULT_JANITOR_POLICY: JanitorPolicy = {
  ownerGoneGraceMs: 2 * MINUTE,
  runLostAfterMs: 5 * MINUTE,
  orphanGraceMs: HOUR,
  releaseRetryMs: 5 * MINUTE,
  hostGoneAfterMs: 7 * DAY,
  transcripts: { maxAgeMs: 3 * DAY, maxTotalBytes: 2 * 1024 ** 3, maxFileBytes: 256 * 1024 ** 2 },
  logs: { maxAgeMs: 14 * DAY, maxTotalBytes: 1024 ** 3, maxFileBytes: null, keepNewest: 1 },
  cache: { maxIdleMs: 30 * DAY, maxTotalBytes: 20 * 1024 ** 3 },
  depStore: { maxIdleMs: 14 * DAY, maxTotalBytes: 10 * 1024 ** 3 },
  disk: { maxBytes: null, minFreeBytes: 2 * 1024 ** 3 },
};

/** Which leased owners are alive right now. */
export interface OwnerLiveness {
  /**
   * False when the leases could not be read. Every leased owner is then
   * treated as alive: an unreadable lease never condemns a resource.
   */
  readonly readable: boolean;
  /** Keys built with `ownerKey`. */
  readonly live: ReadonlySet<string>;
}

/** What was found on disk for one path. */
export interface PathFacts {
  readonly exists: boolean;
  readonly bytes: number;
  readonly newestMtimeMs: number;
  /** False when part of the tree was unreadable; such an entry is never swept on age. */
  readonly complete: boolean;
}

/** One entry found under a managed root. */
export interface RootEntry extends PathFacts {
  readonly path: string;
  readonly type: EntryType;
}

/**
 * What a managed root is for.
 * - `work`, `cache`, `deps`: untracked entries are orphans.
 * - `transcripts`, `logs`: files are pruned by age and total size.
 */
export type RootRole = "work" | "cache" | "deps" | "transcripts" | "logs";

/** The scan of one managed root. */
export interface RootListing {
  readonly role: RootRole;
  readonly path: string;
  /** False when the root could not be listed; nothing is swept from it. */
  readonly readable: boolean;
  /** True when the root carries {@link ROOT_MARKER} with this installation's id. */
  readonly managed: boolean;
  /** True when the marker names another installation. The root is then not looked into. */
  readonly foreign?: boolean;
  /** Size of everything under the root, for the disk budget. */
  readonly totalBytes: number;
  /**
   * `work`/`cache`/`deps`: the entries that are candidates for the orphan sweep (the
   * root's children, and the children of any directory that contains a
   * tracked resource). `transcripts`/`logs`: every file, at any depth.
   */
  readonly entries: readonly RootEntry[];
}

/** Everything {@link planJanitor} decides from. */
export interface JanitorInput {
  readonly now: Date;
  /** The database's clock, on which hosts note that they were seen: this host's own may be wrong. */
  readonly hostClock: Date;
  /** The identity of the machine this janitor runs on. */
  readonly host: string;
  /** Every non-released ledger row, from every host. */
  readonly resources: readonly ResourceRecord[];
  readonly owners: OwnerLiveness;
  /**
   * The pull request of each run that belongs to an open one, by run id. Null
   * when it could not be read: then no log goes for its age.
   */
  readonly openRuns: ReadonlyMap<string, string> | null;
  readonly hosts: readonly HostRecord[];
  /** Measurements of this host's path resources, by resource id. */
  readonly measured: ReadonlyMap<string, PathFacts>;
  /** Scans of the managed roots. Roots must not contain one another. */
  readonly roots: readonly RootListing[];
  /** Free space of the file system holding the work root; null when unreadable. */
  readonly disk: DiskSpace | null;
  readonly policy: JanitorPolicy;
}

/** Why a ledger resource is being released. */
export type ReleaseReason =
  | "expired"
  | "owner-gone"
  | "retry-release"
  | "prune-age"
  | "prune-size"
  | "prune-oversize"
  | "store-idle"
  | "store-quota"
  | "disk-pressure";

/** Why an untracked path is being removed. */
export type RemovePathReason = "orphan" | "prune-age" | "prune-size" | "prune-oversize";

/** One thing the janitor will do. */
export type JanitorAction =
  | {
      /** Remove the thing a ledger row names, then mark the row released. */
      readonly type: "release";
      readonly resourceId: string;
      readonly kind: ResourceKind;
      readonly locator: string;
      readonly reason: ReleaseReason;
      /** The row version the decision was made on; the release is skipped if it changed. */
      readonly version: number;
      /** Expected bytes freed; null when unknown or not a path. */
      readonly bytes: number | null;
    }
  | {
      /** Mark a row released without removing anything: it is out of reach. */
      readonly type: "forget";
      readonly resourceId: string;
      readonly kind: ResourceKind;
      readonly locator: string;
      readonly host: string;
      readonly reason: "host-gone";
    }
  | {
      /** Remove something on disk that no ledger row names. */
      readonly type: "remove-path";
      readonly path: string;
      /** The managed root it is confined to. */
      readonly root: string;
      readonly role: RootRole;
      readonly reason: RemovePathReason;
      readonly bytes: number;
    };

/** Something the janitor noticed and did not act on. Stable codes for logs. */
export interface JanitorWarning {
  readonly code:
    | "owners-unreadable"
    | "root-unreadable"
    | "root-unmanaged"
    | "root-foreign"
    | "tracked-by-other-host"
    | "expired-in-use"
    | "needed-by-live"
    | "writer-alive"
    | "disk-unreadable"
    | "over-budget"
    | "silent-host";
  readonly detail: string;
  readonly resourceId?: string;
}

/** Whether this host may take agent jobs, judged on current measurements. */
export interface DiskVerdict {
  readonly acceptAgentJobs: boolean;
  /** Null when accepting. */
  readonly reason: "min-free-disk" | "max-disk" | "disk-unreadable" | null;
  readonly freeBytes: number | null;
  readonly usedBytes: number | null;
}

/** The janitor's decision. */
export interface JanitorPlan {
  /**
   * In execution order: processes and containers first, then each resource
   * before the one it depends on.
   */
  readonly actions: readonly JanitorAction[];
  readonly warnings: readonly JanitorWarning[];
  /** The verdict BEFORE the actions run. */
  readonly disk: DiskVerdict;
  /** Sum of the bytes the actions expect to free. */
  readonly expectedFreedBytes: number;
}
