import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import { HostError } from "../../../src/forge/types.js";
import type { ChangedFile, PrSize, PullRequest } from "../../../src/forge/types.js";
import type { ChangeSource, CheckoutFacts } from "../../../src/pipeline/limits/changeSource.js";
import { measurePullRequest } from "../../../src/pipeline/limits/measurePullRequest.js";
import { DEFAULT_SIZE_LIMITS } from "../../../src/pipeline/limits/sizeTypes.js";
import { MemoryLogger } from "../../fakes/logger.js";

const PULL: PullRequest = {
  ref: { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 },
  hostId: "7",
  state: "open",
  draft: false,
  title: "Add widgets",
  body: "",
  author: { login: "alice", id: "1001" },
  headBranch: "widgets",
  headSha: "h1",
  headIsFork: false,
  baseBranch: "main",
  labels: [],
  requestedReviewers: [],
  updatedAt: "2026-03-01T00:00:00Z",
  url: "https://forge.example/octo-org/widgets/7",
};

const changed = (...paths: string[]): ChangedFile[] =>
  paths.map((path) => ({ path, status: "modified" }));
const TREE = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
const stat = (path: string, addedLines: number, linesAfter: number) => ({
  path,
  addedLines,
  deletedLines: 1,
  linesBefore: 3,
  linesAfter,
});
const FACTS: CheckoutFacts = {
  baseSha: "base1",
  files: [stat("src/a.ts", 10, 12), stat("yarn.lock", 900, 1200)],
  tree: { ...TREE, manifestPaths: ["package.json"], baseManifestPaths: ["package.json"] },
};
const SIZE: PrSize = { changedFiles: 2, additions: 910, deletions: 2 };

function measure(over: Partial<ChangeSource> = {}) {
  const log = new MemoryLogger();
  const source: ChangeSource = {
    pull: () => Promise.resolve(PULL),
    size: () => Promise.resolve(SIZE),
    files: () => Promise.resolve(changed("src/a.ts", "yarn.lock")),
    checkout: () => Promise.resolve(FACTS),
    ...over,
  };
  const question = { threadKey: "octo-org/widgets#7", headSha: "h1", step: "review" } as const;
  return { log, reading: measurePullRequest(source, question, DEFAULT_SIZE_LIMITS, log) };
}

const NO_TOTALS = { changedLines: null, files: null };

describe("measurePullRequest", () => {
  it("measures the checkout's figures, exclusions applied", async () => {
    const reading = await measure().reading;
    assert.ok("pr" in reading);
    assert.equal(reading.pr.changedLines, 11);
    assert.equal(reading.pr.files, 1);
    assert.equal(reading.pr.excludedFiles, 1);
    assert.equal(reading.pr.counted[0]?.linesAfter, 12);
  });

  it("counts a file only the checkout reports", async () => {
    const files = [...FACTS.files, stat("src/b.ts", 4, 6)];
    const checkout = () => Promise.resolve({ ...FACTS, files });
    const reading = await measure({ checkout }).reading;
    assert.ok("pr" in reading);
    assert.equal(reading.pr.files, 2);
  });

  it("a truncated file list is unmeasured, with the forge's own totals", async () => {
    const totals = { changedLines: 912, files: 2 };
    const short = () => Promise.resolve(changed("src/a.ts"));
    const refused = () => Promise.reject(new HostError("truncated", "too many files"));
    for (const files of [short, refused]) {
      const { reading, log } = measure({ files });
      assert.deepEqual(await reading, { unmeasured: "file-list-truncated", totals });
      assert.equal(log.events[0]?.name, "limit.unmeasured");
    }
  });

  it("an unreadable file list is unmeasured, and an unreported total stays unknown", async () => {
    const reading = await measure({
      files: () => Promise.reject(new HostError("transient", "bad gateway")),
      size: () => Promise.resolve({ changedFiles: 2, additions: null, deletions: null }),
    }).reading;
    const totals = { changedLines: null, files: 2 };
    assert.deepEqual(reading, { unmeasured: "file-list-unreadable", totals });
  });

  it("an unreadable checkout, or one without a file the forge lists, is unmeasured", async () => {
    const broken = await measure({ checkout: () => Promise.reject(new Error("git failed")) })
      .reading;
    assert.deepEqual(broken, { unmeasured: "checkout-unreadable", totals: NO_TOTALS });
    const files = () => Promise.resolve(changed("src/a.ts", "src/hidden.ts"));
    const differs = await measure({ files }).reading;
    assert.deepEqual(differs, { unmeasured: "sources-disagree", totals: NO_TOTALS });
  });

  it("a rename the checkout pairs and the forge lists as two files is measured", async () => {
    const files = () => Promise.resolve(changed("src/a.ts", "src/old.ts", "src/new.ts"));
    const facts = {
      ...FACTS,
      files: [...FACTS.files, { ...stat("src/new.ts", 1, 1), oldPath: "src/old.ts" }],
    };
    const reading = await measure({ files, checkout: () => Promise.resolve(facts) }).reading;
    assert.ok("pr" in reading);
    assert.equal(reading.pr.files, 2);
  });

  it("gives no figures about another commit", async () => {
    const pull = () => Promise.resolve({ ...PULL, headSha: "h2" });
    await assert.rejects(
      measure({ pull }).reading,
      (error) => error instanceof HostError && error.kind === "head_moved",
    );
  });

  it("passes on a failure that is not about the change", async () => {
    const limited = Object.assign(new Error("slow down"), {
      retryClass: "rate-limited",
      retryAt: new Date("2026-03-01T01:00:00Z"),
    });
    for (const over of [
      { files: () => Promise.reject(limited) },
      { checkout: () => Promise.reject(limited) },
    ]) {
      await assert.rejects(measure(over).reading, limited);
    }
    const size = () => Promise.reject(new TransientError("bad gateway"));
    await assert.rejects(measure({ size }).reading, TransientError);
  });
});
