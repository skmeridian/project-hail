import type {
  Clock,
  JsonValue,
  RuntimeConfigAudit,
  RuntimeConfigStore,
} from "../../src/core/types.js";

/** Runtime configuration in memory; every change appends an audit entry, as in the Postgres store. */
export class MemoryRuntimeConfigStore implements RuntimeConfigStore {
  private readonly values = new Map<string, JsonValue>();
  private readonly trail: RuntimeConfigAudit[] = [];

  constructor(private readonly clock: Pick<Clock, "now">) {}

  get(key: string): Promise<JsonValue | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }

  getAll(): Promise<Readonly<Record<string, JsonValue>>> {
    const sorted = [...this.values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Promise.resolve(Object.fromEntries(sorted));
  }

  async set(key: string, value: JsonValue, actor: string): Promise<void> {
    if (value === null) {
      await this.clear(key, actor);
      return;
    }
    if (key === "") throw new Error("a runtime configuration key must not be empty");
    const oldValue = this.values.get(key) ?? null;
    this.values.set(key, value);
    this.trail.push({ key, actor, at: this.clock.now(), oldValue, newValue: value });
  }

  clear(key: string, actor: string): Promise<boolean> {
    const oldValue = this.values.get(key);
    if (oldValue === undefined) return Promise.resolve(false);
    this.values.delete(key);
    this.trail.push({ key, actor, at: this.clock.now(), oldValue, newValue: null });
    return Promise.resolve(true);
  }

  audit(key?: string, limit = 100): Promise<RuntimeConfigAudit[]> {
    const bounded = Math.min(1_000, Math.max(1, Math.floor(limit)));
    const rows = this.trail.filter((entry) => key === undefined || entry.key === key);
    return Promise.resolve(rows.reverse().slice(0, bounded));
  }
}
