import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MemoryEtagCache, etagCacheKey } from "../../src/forge/etagCache.js";
import type { CachedResponse } from "../../src/forge/etagCache.js";

const entry = (text: string): CachedResponse => ({
  etag: `"${text}"`,
  status: 200,
  headers: {},
  text,
});

describe("MemoryEtagCache", () => {
  it("drops the entry used least recently when full", () => {
    const cache = new MemoryEtagCache({ maxEntries: 2 });
    cache.set("a", entry("a"));
    cache.set("b", entry("b"));
    assert.equal(cache.get("a")?.text, "a");
    cache.set("c", entry("c"));
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a")?.text, "a");
    assert.equal(cache.get("c")?.text, "c");
    assert.equal(cache.size, 2);
  });

  it("refuses a body over the size limit and forgets the older entry for that key", () => {
    const cache = new MemoryEtagCache({ maxEntryBytes: 4 });
    cache.set("a", entry("old"));
    cache.set("a", entry("too large"));
    assert.equal(cache.get("a"), undefined);
    cache.set("a", entry("new"));
    cache.delete("a");
    assert.equal(cache.size, 0);
  });
});

describe("MemoryEtagCache size", () => {
  it("keeps a page of 100 pull requests, which is about 2 million characters", () => {
    const cache = new MemoryEtagCache();
    cache.set("page", entry("x".repeat(2_400_000)));
    assert.notEqual(cache.get("page"), undefined);
  });

  it("drops the oldest entries when the total is over its limit", () => {
    const cache = new MemoryEtagCache({ maxTotalBytes: 6 });
    cache.set("a", entry("aaa"));
    cache.set("a", entry("aaa"));
    cache.set("b", entry("bbb"));
    assert.equal(cache.size, 2);
    cache.set("c", entry("ccc"));
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.size, 2);
  });
});

describe("etagCacheKey", () => {
  it("differs whenever identity, credential scope, media type or URL differs", () => {
    const base = {
      identity: "bot",
      scope: "octo-org/widgets",
      accept: "application/json",
      url: "https://forge.example/a",
    };
    const keys = new Set([
      etagCacheKey(base),
      etagCacheKey({ ...base, identity: "operator" }),
      etagCacheKey({ ...base, scope: "octo-org/gadgets" }),
      etagCacheKey({ ...base, accept: "text/x-diff" }),
      etagCacheKey({ ...base, url: "https://forge.example/a?page=2" }),
    ]);
    assert.equal(keys.size, 5);
  });
});
