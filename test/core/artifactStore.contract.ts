// Behaviour every preserved-work store must have. Run against the in-memory
// fake (unit test) and against Postgres (integration test).
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { ArtifactStore, NewPreservedWork } from "../../src/core/artifacts.js";
import { sha256Hex } from "../../src/core/artifacts.js";

const at = (iso: string): Date => new Date(iso);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const PATCH = bytes("--- a/src/a.ts\r\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n\u0000\u00ff");

function work(id: string, over: Partial<NewPreservedWork> = {}): NewPreservedWork {
  return {
    id,
    threadKey: "octo-org/widgets#7",
    headSha: "aaa111",
    baseSha: "000aaa",
    runId: `run-${id}`,
    patch: PATCH,
    createdAt: at("2026-03-01T10:00:00Z"),
    ...over,
  };
}

/** Registers the shared preserved-work tests. `make` returns an empty store each time. */
export function artifactStoreContract(name: string, make: () => Promise<ArtifactStore>): void {
  describe(`preserved-work store contract: ${name}`, () => {
    let store: ArtifactStore;
    beforeEach(async () => {
      store = await make();
    });

    it("stores a patch with its base, size and digest, and returns the same bytes", async () => {
      const entry = await store.save(work("w1"));
      assert.deepEqual(entry, {
        id: "w1",
        threadKey: "octo-org/widgets#7",
        headSha: "aaa111",
        baseSha: "000aaa",
        runId: "run-w1",
        bytes: PATCH.byteLength,
        sha256: sha256Hex(PATCH),
        createdAt: at("2026-03-01T10:00:00Z"),
        takenAt: null,
        takenBy: null,
      });
      assert.deepEqual(await store.read("w1"), PATCH);
      assert.equal(await store.read("missing"), null);
    });

    it("is idempotent per run: a second save keeps the first patch", async () => {
      await store.save(work("w1"));
      const again = await store.save(work("w2", { runId: "run-w1", patch: bytes("other") }));
      assert.equal(again.id, "w1");
      assert.deepEqual(await store.read("w1"), PATCH);
      assert.equal(await store.read("w2"), null);
    });

    it("refuses an id that another run already used", async () => {
      await store.save(work("w1"));
      await assert.rejects(store.save(work("w1", { runId: "run-other" })), /could not be stored/u);
    });

    it("offers the newest untaken patch of a thread, and each patch to one run only", async () => {
      assert.equal(await store.latestOpen("octo-org/widgets#7"), null);
      await store.save(work("w1"));
      await store.save(work("w2", { createdAt: at("2026-03-01T11:00:00Z") }));
      await store.save(work("w3", { threadKey: "octo-org/widgets#8" }));
      // The newest of all, and it applies to no commit.
      const settled = { runId: "conflict:job-1:w4", createdAt: at("2026-03-01T13:00:00Z") };
      await store.save(work("w4", settled));
      assert.equal((await store.latestOpen("octo-org/widgets#7"))?.id, "w2");
      const taken = at("2026-03-01T12:00:00Z");
      const takes = await Promise.all(
        Array.from({ length: 8 }, (_, i) => store.take("w2", `run-next-${String(i)}`, taken)),
      );
      assert.equal(takes.filter(Boolean).length, 1);
      assert.equal(await store.take("missing", "run-x", taken), false);
      assert.equal((await store.latestOpen("octo-org/widgets#7"))?.id, "w1");
      assert.deepEqual(await store.read("w2"), PATCH); // still readable by the run that took it
    });

    it("finds an entry by its id, also one that a run has taken", async () => {
      await store.save(work("w1"));
      await store.take("w1", "run-next", at("2026-03-01T12:00:00Z"));
      const entry = await store.entry("w1");
      assert.deepEqual([entry?.id, entry?.baseSha, entry?.takenBy], ["w1", "000aaa", "run-next"]);
      assert.equal(await store.entry("missing"), null);
    });

    it("selects the newest untaken patch made against the requested base", async () => {
      await store.save(work("w1"));
      await store.save(work("w2", { baseSha: "bbb222", createdAt: at("2026-03-01T12:00:00Z") }));
      await store.save(work("w3", { createdAt: at("2026-03-01T11:00:00Z") }));
      assert.equal((await store.latestOpenOn("octo-org/widgets#7", "000aaa"))?.id, "w3");
      assert.equal((await store.latestOpenOn("octo-org/widgets#7", "bbb222"))?.id, "w2");
    });
  });
}
