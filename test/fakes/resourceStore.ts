import type {
  HostRecord,
  NewResource,
  OwnerRef,
  ResourceFilter,
  ResourceIntent,
  ResourceRecord,
  ResourceStore,
} from "../../src/core/resources.js";
import {
  DEFAULT_TTL_MS,
  ResourceConflictError,
  ResourceUnavailableError,
  ownerKey,
  validateHolder,
  validateNewResource,
} from "../../src/core/resources.js";

/**
 * The resource ledger in memory. It models what matters for behaviour: the
 * compare-and-set state changes, the live-locator uniqueness rule, the
 * version counter and the "changed exactly once" disk flag. It passes the
 * same behavioural suite as the Postgres store.
 */
export class MemoryResourceStore implements ResourceStore {
  private readonly rows = new Map<string, ResourceRecord>();
  private readonly hosts = new Map<string, HostRecord>();
  private nextId = 1;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Every row including released ones, for assertions. */
  all(): ResourceRecord[] {
    return [...this.rows.values()];
  }

  private update(
    id: string,
    allowed: (row: ResourceRecord) => boolean,
    change: (row: ResourceRecord, now: Date) => Partial<ResourceRecord>,
  ): ResourceRecord | null {
    const row = this.rows.get(id);
    if (row === undefined || !allowed(row)) return null;
    const now = this.now();
    const next = { ...row, updatedAt: now, ...change(row, now), version: row.version + 1 };
    this.rows.set(id, next);
    return next;
  }

  private assertLocatorFree(host: string, kind: string, locator: string, except?: string): void {
    for (const row of this.rows.values()) {
      if (row.id === except || row.state === "released") continue;
      if (row.host === host && row.kind === kind && row.locator === locator) {
        throw new ResourceConflictError(`a live ${kind} resource already uses this locator`);
      }
    }
  }

  register(resource: NewResource): Promise<ResourceRecord> {
    return this.insert(resource, resource.locator, undefined);
  }

  registerIntent(intent: ResourceIntent): Promise<ResourceRecord> {
    return this.insert(intent, undefined, intent.marker);
  }

  private insert(
    resource: Omit<NewResource, "locator">,
    locator: string | undefined,
    marker: string | undefined,
  ): Promise<ResourceRecord> {
    try {
      validateNewResource({
        ...resource,
        ...(locator === undefined ? {} : { locator }),
        ...(marker === undefined ? {} : { marker }),
      });
      if (locator !== undefined) this.assertLocatorFree(resource.host, resource.kind, locator);
      const now = this.now();
      if (resource.dependsOn !== undefined) {
        const needed = this.update(
          resource.dependsOn,
          (row) => row.state === "active",
          () => ({ lastUsedAt: now }),
        );
        if (needed === null) {
          throw new ResourceUnavailableError(`resource ${resource.dependsOn} is not active`);
        }
      }
      const id = String(this.nextId++);
      const record: ResourceRecord = {
        id,
        kind: resource.kind,
        locator: locator ?? "",
        host: resource.host,
        owner: resource.owner,
        holder: null,
        dependsOn: resource.dependsOn ?? null,
        state: "active",
        version: 1,
        sizeBytes: null,
        createdAt: now,
        expiresAt: resource.expiresAt ?? new Date(now.getTime() + DEFAULT_TTL_MS[resource.kind]),
        lastUsedAt: now,
        updatedAt: now,
        releasedAt: null,
        attempts: 0,
        error: null,
        meta: resource.meta ?? {},
        ...(resource.generation === undefined ? {} : { generation: resource.generation }),
        ...(marker === undefined ? {} : { marker }),
      };
      this.rows.set(id, record);
      return Promise.resolve(record);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  attach(id: string, locator: string, generation: string): Promise<void> {
    try {
      if (locator.trim() === "") throw new TypeError("resource locator must not be empty");
      const row = this.rows.get(id);
      if (row === undefined || row.state !== "active") return Promise.resolve();
      if (row.locator === locator && row.generation === generation) return Promise.resolve();
      this.assertLocatorFree(row.host, row.kind, locator, id);
      this.update(
        id,
        () => true,
        () => ({ locator, generation }),
      );
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  release(id: string): Promise<void> {
    this.update(
      id,
      (row) => row.state !== "released",
      (_row, now) => ({ state: "released", releasedAt: now }),
    );
    return Promise.resolve();
  }

  extend(id: string, expiresAt: Date): Promise<boolean> {
    const extended = this.update(
      id,
      (row) => row.state === "active",
      () => ({ expiresAt, lastUsedAt: this.now() }),
    );
    return Promise.resolve(extended !== null);
  }

  isNeeded(id: string): Promise<boolean> {
    const needs = (row: ResourceRecord): boolean =>
      row.dependsOn === id && row.state !== "released";
    return Promise.resolve([...this.rows.values()].some(needs));
  }

  get(id: string): Promise<ResourceRecord | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  list(filter: ResourceFilter = {}): Promise<ResourceRecord[]> {
    const states = filter.states ?? ["active", "releasing"];
    const owner = filter.owner;
    const rows = [...this.rows.values()].filter(
      (row) =>
        states.includes(row.state) &&
        (filter.host === undefined || row.host === filter.host) &&
        (filter.kinds === undefined || filter.kinds.includes(row.kind)) &&
        (owner === undefined ||
          (owner.lease === undefined
            ? row.owner.kind === owner.kind && row.owner.id === owner.id
            : ownerKey(row.owner) === ownerKey(owner))),
    );
    rows.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || Number(a.id) - Number(b.id),
    );
    return Promise.resolve(rows);
  }

  setLocator(id: string, locator: string): Promise<boolean> {
    try {
      if (locator.trim() === "") throw new TypeError("resource locator must not be empty");
      const row = this.rows.get(id);
      if (row === undefined || row.state !== "active") return Promise.resolve(false);
      this.assertLocatorFree(row.host, row.kind, locator, id);
      this.update(
        id,
        () => true,
        () => ({ locator }),
      );
      return Promise.resolve(true);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  touch(id: string, change: { expiresAt?: Date; sizeBytes?: number } = {}): Promise<boolean> {
    const next = this.update(
      id,
      (row) => row.state === "active",
      (row, now) => ({
        lastUsedAt: now,
        expiresAt: change.expiresAt ?? row.expiresAt,
        sizeBytes: change.sizeBytes ?? row.sizeBytes,
      }),
    );
    return Promise.resolve(next !== null);
  }

  hold(id: string, holder: OwnerRef): Promise<boolean> {
    try {
      validateHolder(holder);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const next = this.update(
      id,
      (row) => row.state === "active",
      (_row, now) => ({ holder, lastUsedAt: now }),
    );
    return Promise.resolve(next !== null);
  }

  unhold(id: string, holder: OwnerRef): Promise<boolean> {
    const next = this.update(
      id,
      (row) => row.holder !== null && ownerKey(row.holder) === ownerKey(holder),
      (_row, now) => ({ holder: null, lastUsedAt: now }),
    );
    return Promise.resolve(next !== null);
  }

  beginRelease(
    id: string,
    options: { staleAfterMs: number; ifVersion?: number },
  ): Promise<ResourceRecord | null> {
    const staleBefore = this.now().getTime() - options.staleAfterMs;
    return Promise.resolve(
      this.update(
        id,
        (row) =>
          (options.ifVersion === undefined || row.version === options.ifVersion) &&
          (row.state === "active" ||
            (row.state === "releasing" && row.updatedAt.getTime() <= staleBefore)),
        () => ({ state: "releasing" }),
      ),
    );
  }

  completeRelease(
    id: string,
    result: { sizeBytes?: number; note?: string } = {},
  ): Promise<boolean> {
    const next = this.update(
      id,
      (row) => row.state === "releasing",
      (row, now) => ({
        state: "released",
        releasedAt: now,
        sizeBytes: result.sizeBytes ?? row.sizeBytes,
        error: result.note ?? null,
      }),
    );
    return Promise.resolve(next !== null);
  }

  failRelease(id: string, error: string): Promise<boolean> {
    const next = this.update(
      id,
      (row) => row.state === "releasing",
      (row) => ({ attempts: row.attempts + 1, error: error.slice(0, 2000) }),
    );
    return Promise.resolve(next !== null);
  }

  forget(id: string, note: string): Promise<boolean> {
    const next = this.update(
      id,
      (row) => row.state !== "released",
      (_row, now) => ({ state: "released", releasedAt: now, error: note }),
    );
    return Promise.resolve(next !== null);
  }

  heartbeatHost(host: string): Promise<void> {
    const known = this.hosts.get(host);
    this.hosts.set(host, { host, lastSeenAt: this.now(), diskBlocked: known?.diskBlocked ?? null });
    return Promise.resolve();
  }

  listHosts(): Promise<HostRecord[]> {
    return Promise.resolve([...this.hosts.values()].sort((a, b) => a.host.localeCompare(b.host)));
  }

  hostClock(): Promise<Date> {
    return Promise.resolve(this.now());
  }

  setDiskBlocked(host: string, reason: string | null): Promise<boolean> {
    const known = this.hosts.get(host) ?? { host, lastSeenAt: this.now(), diskBlocked: null };
    this.hosts.set(host, { ...known, diskBlocked: reason });
    return Promise.resolve(known.diskBlocked !== reason);
  }
}
