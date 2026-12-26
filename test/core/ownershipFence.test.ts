import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  OwnershipLostError,
  ownershipWriteFence,
  unfenced,
} from "../../src/core/ownershipFence.js";
import type { FenceTransaction } from "../../src/core/ownershipFence.js";
import { decideAfterError } from "../../src/core/retry.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const HELD = {
  ...{ repoId: "https://forge.example#id:101", instanceId: "hail-a", epoch: 3 },
  share: { process: "process-1", since: "then" },
};

function answering(rows: readonly unknown[]): FenceTransaction & { asked: unknown[] } {
  const asked: unknown[] = [];
  return {
    asked,
    query: (_text, params) => {
      asked.push(params);
      return Promise.resolve({ rows });
    },
  };
}

describe("ownershipWriteFence", () => {
  it("asks the database for exactly the lease the work was decided under", async () => {
    const tx = answering([{}]);
    await ownershipWriteFence((key) => (key === "octo-org/widgets#1" ? HELD : null))(
      tx,
      "octo-org/widgets#1",
    );
    // Then whether the thread still has the key.
    assert.deepEqual(tx.asked, [
      [HELD.repoId, "hail-a", 3, "process-1", "then"],
      ["octo-org/widgets#1"],
    ]);
  });

  it("refuses without a lease, and when the database does not confirm it", async () => {
    const none = answering([{}]);
    await assert.rejects(
      ownershipWriteFence(() => null)(none, "octo-org/widgets#1"),
      OwnershipLostError,
    );
    assert.deepEqual(none.asked, [], "no lease: nothing to ask");
    await assert.rejects(
      ownershipWriteFence(() => HELD)(answering([]), "octo-org/widgets#1"),
      OwnershipLostError,
    );
  });

  it("hands the job back soon and without spending an attempt", () => {
    const now = new Date("2026-03-01T12:00:00Z");
    const decision = decideAfterError(new OwnershipLostError("r"), {
      attempt: 1,
      createdAt: now,
      now,
    });
    assert.equal(decision.action, "requeue");
    assert.ok(decision.availableAt.getTime() - now.getTime() <= 60_000);
  });
});

describe("unfenced", () => {
  it("needs a reason", () => {
    assert.throws(() => unfenced(" "), TypeError);
  });

  it("is called nowhere under src/: the composed worker always writes behind the fence", () => {
    const callers = readdirSync(SRC, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => /\bunfenced\b/u.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).split("\\").join("/"));
    assert.deepEqual(callers, ["core/ownershipFence.ts"], "only its definition");
  });
});
