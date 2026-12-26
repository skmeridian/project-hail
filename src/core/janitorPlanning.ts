/**
 * Working state of one janitor planning pass: which rows are selected, and
 * the questions every rule asks ("is it in use?", "is it still needed?").
 * Pure; internal to the janitor's decision.
 */
import type { JanitorAction, JanitorInput, JanitorWarning, ReleaseReason } from "./janitorTypes.js";
import type { OwnerRef, ResourceRecord } from "./resources.js";
import { HOSTLESS_KINDS, LEASED_OWNER_KINDS, ownerKey, PATH_KINDS } from "./resources.js";

/** True for a resource that runs, and can therefore write files: a process or a container. */
export function isRunningKind(row: Pick<ResourceRecord, "kind">): boolean {
  return row.kind === "process" || row.kind === "container";
}

/**
 * Could the running resource `runner` be writing to the path resource
 * `target`? Yes when they are on the same host and belong together: the same
 * owner, the runner's owner holding the path, or either one depending on the
 * other. Deleting under a live writer is how a removal gets steered outside
 * its root, so the answer errs towards yes.
 */
export function mayWriteTo(runner: ResourceRecord, target: ResourceRecord): boolean {
  if (!isRunningKind(runner) || !PATH_KINDS.has(target.kind)) return false;
  if (runner.host !== target.host) return false;
  const owner = ownerKey(runner.owner);
  return (
    owner === ownerKey(target.owner) ||
    (target.holder !== null && owner === ownerKey(target.holder)) ||
    runner.dependsOn === target.id ||
    target.dependsOn === runner.id
  );
}

/**
 * Locators of the live path resources of EVERY host. Several workers may
 * share one volume, so a path another host registered is not untracked here.
 */
export function pathLocators(resources: readonly ResourceRecord[]): string[] {
  return resources
    .filter((row) => row.state !== "released" && PATH_KINDS.has(row.kind) && row.locator !== "")
    .map((row) => row.locator);
}

/** Working state of one planning pass. */
export class Planning {
  readonly now: number;
  readonly selected = new Map<string, ReleaseReason>();
  readonly forgotten = new Set<string>();
  readonly warnings: JanitorWarning[] = [];
  readonly pathActions: Extract<JanitorAction, { type: "remove-path" }>[] = [];
  private readonly dependents = new Map<string, ResourceRecord[]>();
  readonly local: ResourceRecord[];
  readonly remote: ResourceRecord[];

  constructor(readonly input: JanitorInput) {
    this.now = input.now.getTime();
    const rows = input.resources.filter((row) => row.state !== "released");
    for (const row of rows) {
      if (row.dependsOn === null) continue;
      const list = this.dependents.get(row.dependsOn) ?? [];
      list.push(row);
      this.dependents.set(row.dependsOn, list);
    }
    const isLocal = (row: ResourceRecord): boolean =>
      row.host === input.host || HOSTLESS_KINDS.has(row.kind);
    this.local = rows.filter(isLocal);
    this.remote = rows.filter((row) => !isLocal(row));
  }

  private alive(ref: OwnerRef): boolean {
    // A holder that holds no lease cannot be seen to die; treat it as alive.
    if (!LEASED_OWNER_KINDS.has(ref.kind)) return true;
    return !this.input.owners.readable || this.input.owners.live.has(ownerKey(ref));
  }

  /** True when a live lease protects the row. Unreadable leases protect. */
  inUse(row: ResourceRecord): boolean {
    if (LEASED_OWNER_KINDS.has(row.owner.kind) && this.alive(row.owner)) return true;
    return row.holder !== null && this.alive(row.holder);
  }

  /** How long the host of a row has given no sign of life. One that never ran a janitor is judged by the row. */
  silentForMs(row: ResourceRecord): number {
    const seen = this.input.hosts.find(({ host }) => host === row.host)?.lastSeenAt.getTime();
    const now = this.input.hostClock.getTime();
    return now - (seen ?? Math.max(row.updatedAt.getTime(), row.lastUsedAt.getTime()));
  }

  leaving(id: string): boolean {
    return this.selected.has(id) || this.forgotten.has(id);
  }

  /** True when every resource that needs this one is itself going away. */
  unneeded(row: ResourceRecord): boolean {
    return (this.dependents.get(row.id) ?? []).every((dependent) => this.leaving(dependent.id));
  }

  /**
   * True when a process or container that could be writing to this path is
   * not being stopped in this pass. Such a path must wait: the writer goes
   * first, always.
   */
  writerStaying(row: ResourceRecord): boolean {
    if (!PATH_KINDS.has(row.kind)) return false;
    return this.local.some((other) => mayWriteTo(other, row) && !this.leaving(other.id));
  }

  /** A row this host may evict for policy reasons (age, size, pressure). */
  evictable(row: ResourceRecord): boolean {
    return (
      row.state === "active" &&
      !this.leaving(row.id) &&
      !this.inUse(row) &&
      this.unneeded(row) &&
      !this.writerStaying(row)
    );
  }

  bytesOf(row: ResourceRecord): number | null {
    return this.input.measured.get(row.id)?.bytes ?? row.sizeBytes;
  }

  warn(code: JanitorWarning["code"], detail: string, resourceId?: string): void {
    this.warnings.push(resourceId === undefined ? { code, detail } : { code, detail, resourceId });
  }

  /** Bytes the current selection is expected to free. */
  freedBytes(): number {
    let total = 0;
    for (const row of this.local) {
      if (this.selected.has(row.id)) total += this.bytesOf(row) ?? 0;
    }
    for (const action of this.pathActions) total += action.bytes;
    return total;
  }
}

/** Selects least-recently-used rows until `excess` bytes are covered. */
export function evictOldest(
  plan: Planning,
  candidates: readonly ResourceRecord[],
  excess: number,
  reason: ReleaseReason,
): number {
  const oldestFirst = [...candidates].sort(
    (a, b) => a.lastUsedAt.getTime() - b.lastUsedAt.getTime() || a.id.localeCompare(b.id),
  );
  let remaining = excess;
  for (const row of oldestFirst) {
    if (remaining <= 0) break;
    if (!plan.evictable(row)) continue;
    plan.selected.set(row.id, reason);
    remaining -= plan.bytesOf(row) ?? 0;
  }
  return remaining;
}
