/** A response body kept for conditional requests, with the validator the forge gave for it. */
export interface CachedResponse {
  readonly etag: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

/**
 * Storage for conditional GET requests. A forge answers 304 to a request
 * that carries the validator of an unchanged resource, which usually does
 * not count against the request budget.
 *
 * It is a cache and nothing else: an entry is only ever used after the forge
 * confirmed with a 304 that it is still current, so a stale or lost entry
 * can cost a request but can never produce a wrong answer.
 */
export interface EtagCache {
  get(key: string): CachedResponse | undefined;
  set(key: string, entry: CachedResponse): void;
  delete(key: string): void;
}

/**
 * The cache key of a request. It includes everything that changes the
 * representation or who may see it: the identity, the repository the
 * credential is scoped to, the `accept` header and the full URL. Two
 * credentials never share an entry.
 */
export function etagCacheKey(parts: {
  identity: string;
  scope: string;
  accept: string;
  url: string;
}): string {
  return [parts.identity, parts.scope, parts.accept, parts.url].join("\n");
}

/**
 * A bounded in-memory {@link EtagCache}. When full it drops the entry used
 * least recently, and it refuses a body larger than `maxEntryBytes`, so its
 * memory use has a hard ceiling.
 */
export class MemoryEtagCache implements EtagCache {
  private readonly entries = new Map<string, CachedResponse>();
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;

  constructor(options: { maxEntries?: number; maxEntryBytes?: number } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 500);
    this.maxEntryBytes = Math.max(0, options.maxEntryBytes ?? 1_000_000);
  }

  get(key: string): CachedResponse | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // Re-insert so iteration order is least recently used first.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedResponse): void {
    this.entries.delete(key);
    if (entry.text.length > this.maxEntryBytes) return;
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Number of entries held. */
  get size(): number {
    return this.entries.size;
  }
}
