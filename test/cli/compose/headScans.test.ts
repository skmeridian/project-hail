import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { MAX_HISTORY_CHARS, scanHead } from "../../../src/cli/compose/headScans.js";
import type {
  HeadScanRequest,
  HeadScans,
  ScanCheckout,
} from "../../../src/cli/compose/headScans.js";
import { OwnershipLostError } from "../../../src/core/ownershipFence.js";
import type { ScanResult, ScanSubject } from "../../../src/core/scanResultsPg.js";
import { RateLimitedError } from "../../../src/core/types.js";
import type { SecuritySection, SecuritySettings } from "../../../src/security/fromConfig.js";
import { securitySettingsFromConfig } from "../../../src/security/fromConfig.js";
import { DEFAULT_RISK_RULES } from "../../../src/security/riskyChanges.js";
import type { Vulnerability, VulnScanOutcome } from "../../../src/security/vuln/types.js";
import type { BaseMerges, JudgedMerge } from "../../../src/workspace/baseMerges.js";
import type { MissingFile } from "../../../src/workspace/stillMissing.js";
import type { CiFiles } from "../../../src/workspace/ciFiles.js";
import { HeadMovedError } from "../../../src/workspace/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryScanResultStore } from "../../fakes/scanResultStore.js";
import { diffAdding, SAMPLES } from "../../security/samples.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const SAMPLE = SAMPLES.find((sample) => sample.ruleId === "github-token");
assert.ok(SAMPLE !== undefined);
const SECRET = SAMPLE;

const CLEAN = diffAdding("src/a.ts", ["const answer = 42;"]);
const LEAK = `commit ${"c".repeat(40)}\n\n${diffAdding("src/a.ts", [SECRET.line])}`;

const vuln: Vulnerability = {
  ...{ id: "ADV-1", aliases: [], package: "left-widget", severity: "high", source: "audit" },
};
const report = (...vulnerabilities: Vulnerability[]): VulnScanOutcome => ({
  ok: true,
  vulnerabilities,
});

function settings(
  scan: Partial<SecuritySection["secret_scan"]> = {},
  vulnerabilities: Partial<SecuritySection["vulnerabilities"]> = {},
): SecuritySettings {
  return securitySettingsFromConfig({
    secret_scan: {
      ...{ scan_pull_requests: true, entropy: true, forbidden_files: [], allow: [] },
      ...{ inline_pragma: "hail:allow-secret", ...scan },
    },
    vulnerabilities: {
      ...{ block_severity: "high", block_preexisting: false, required: true, max_age: "24h" },
      sources: [
        {
          ...{ type: "command", name: "audit", run: ["widget-audit"], timeout: "5m" },
          mapping: { items: "findings.*", id: "id", severity: "level" },
        },
      ],
      ...vulnerabilities,
    },
    risky_changes: [],
  });
}

describe("scanHead", () => {
  let store: MemoryScanResultStore;
  let clock: FakeClock;
  let log: MemoryLogger;
  let history: string | Error;
  let atHead: VulnScanOutcome | Error;
  let atBase: VulnScanOutcome;
  let checkouts: number;
  let same: Record<"secrets" | "vulnerabilities", boolean> | Error;
  let merges: BaseMerges | Error;
  let knownThen: readonly JudgedMerge[];
  let sameMerges: boolean;
  let ciFiles: CiFiles | Error;
  beforeEach(() => {
    clock = new FakeClock();
    store = new MemoryScanResultStore(clock);
    log = new MemoryLogger();
    history = CLEAN;
    atHead = report();
    atBase = report();
    checkouts = 0;
    same = { secrets: false, vulnerabilities: false };
    merges = { merges: [], found: [], unjudged: [], judged: [] };
    sameMerges = false;
    ciFiles = {
      changed: ["src/a.ts", "tools/release.sh"],
      definitions: [{ path: "ci/build.yml", text: "run: ./tools/release.sh\n" }],
    };
  });

  const checkout: ScanCheckout = {
    base: BASE,
    history: () => (history instanceof Error ? Promise.reject(history) : Promise.resolve(history)),
    ciFiles: () => (ciFiles instanceof Error ? Promise.reject(ciFiles) : Promise.resolve(ciFiles)),
    sameInputSince: () => (same instanceof Error ? Promise.reject(same) : Promise.resolve(same)),
    baseMerges: (known) => {
      knownThen = known;
      if (merges instanceof Error) return Promise.reject(merges);
      return Promise.resolve({ seen: merges, ignored: ["deps.lock"] });
    },
    sameMergesSince: () => Promise.resolve(sameMerges),
    trees: () => Promise.resolve({ head: "/head", base: "/base", mergeBase: BASE }),
    sources: [
      {
        ...{ id: "audit", reports: "inventory" },
        scan: ({ workspaceDir }) => {
          if (workspaceDir === "/base") return Promise.resolve(atBase);
          return atHead instanceof Error ? Promise.reject(atHead) : Promise.resolve(atHead);
        },
      },
    ],
  };
  const requestWith = (overrides: Partial<HeadScanRequest> = {}): HeadScanRequest => ({
    ...{ threadKey: "octo-org/widgets#7", repoId: "https://forge.example#id:101", pr: 7 },
    ...{ head: HEAD, settings: settings(), signal: new AbortController().signal },
    baseTip: () => Promise.resolve(BASE),
    checkout: (use) => {
      checkouts += 1;
      return use(checkout);
    },
    ...overrides,
  });
  const outcomes = ({ secrets, vulnerabilities }: HeadScans) => [
    secrets.outcome,
    vulnerabilities.outcome,
  ];
  const ask = async (overrides: Partial<HeadScanRequest> = {}) =>
    outcomes(await scanHead({ store, clock, log }, requestWith(overrides)));

  it("scans once per head, base and configuration, and remembers the outcome", async () => {
    assert.deepEqual(await ask(), ["clean", "clean"]);
    assert.deepEqual(await ask(), ["clean", "clean"]);
    assert.equal(checkouts, 1, "a duplicate job does not scan again");
    await ask({ head: "d".repeat(40) });
    assert.equal(checkouts, 2);
    await ask({ head: "d".repeat(40), baseTip: () => Promise.resolve("e".repeat(40)) });
    assert.equal(checkouts, 3, "the base moved");
    // The checkout fetched BASE, so its results are for that base.
    await ask({ settings: settings({ allow: [{ path: "docs/**", reason: "examples" }] }) });
    assert.equal(checkouts, 4, "the allow-list changed");
  });

  it("scans dependencies again when the result is older than the maximum age", async () => {
    await ask();
    clock.advance(23 * 3_600_000);
    await ask();
    assert.equal(checkouts, 1);
    clock.advance(2 * 3_600_000);
    atHead = report(vuln);
    assert.deepEqual(await ask(), ["clean", "blocked"]);
    assert.equal(checkouts, 2);
    assert.equal(store.finds.filter((find) => find.maxAgeMs !== undefined).length, 3);
  });

  it("blocks a secret of any commit, and shows its rule, file and line but never its text", async () => {
    history = LEAK;
    assert.deepEqual(await ask(), ["blocked", "clean"]);
    const seen = JSON.stringify([log.events, [...store.rows.values()]]);
    assert.match(seen, /github-token/u);
    assert.match(seen, /src\/a\.ts/u);
    assert.ok(!seen.includes(SECRET.secret));
    // Read from the store, as the gate does it: the notice still says where.
    const stored = await scanHead({ store, clock, log }, requestWith({ checkout: null }));
    assert.match(stored.secrets.found?.join() ?? "", /^- src\/a\.ts:\d+ \[github-token\] [^,]*$/u);
    assert.ok(!JSON.stringify(stored).includes(SECRET.secret));
    const allow = [{ path: "src/a.ts", rule: "github-token", reason: "invented" }];
    assert.deepEqual(await ask({ settings: settings({ allow }) }), ["clean", "clean"]);
  });

  it("tells a vulnerability the change introduces from one that was there", async () => {
    atHead = report(vuln);
    assert.deepEqual(await ask(), ["clean", "blocked"]);
    store.rows.clear();
    atBase = report(vuln);
    assert.deepEqual(await ask(), ["clean", "clean"]);
  });

  it("is unreadable, and remembers nothing, for every way a scan can fail", async () => {
    const failed: VulnScanOutcome = { ok: false, reason: "timeout", detail: "timed out" };
    const cases: [string, () => void, string[]][] = [
      ["git fails", () => (history = new Error("no")), ["unreadable", "clean"]],
      ["cut off", () => (history = LEAK.slice(0, LEAK.indexOf("+value"))), ["unreadable", "clean"]],
      ["too long", () => (history = " ".repeat(MAX_HISTORY_CHARS + 1)), ["unreadable", "clean"]],
      ["the audit times out", () => (atHead = failed), ["clean", "unreadable"]],
      ["the audit throws", () => (atHead = new Error("no")), ["clean", "unreadable"]],
      ["the base cannot be scanned", () => (atBase = failed), ["clean", "unreadable"]],
    ];
    for (const [name, arrange, expected] of cases) {
      store.rows.clear();
      [history, atHead, atBase] = [CLEAN, report(), report()];
      arrange();
      assert.deepEqual(await ask(), expected, name);
      assert.equal(store.rows.size, 1, `${name}: only the other scan is remembered`);
    }
  });

  it("is unreadable without a repository id, a base branch or a checkout", async () => {
    const both = ["unreadable", "unreadable"];
    assert.deepEqual(await ask({ repoId: null }), both);
    assert.deepEqual(await ask({ baseTip: () => Promise.resolve(null) }), both);
    assert.deepEqual(await ask({ checkout: () => Promise.reject(new Error("disk full")) }), both);
    assert.equal(store.rows.size, 0);
  });

  it("a read makes nothing: what is missing is pending, and has a name for what is asked", async () => {
    const read = (overrides: Partial<HeadScanRequest> = {}) =>
      scanHead({ store, clock, log }, requestWith({ checkout: null, ...overrides }));
    const missing = await read();
    assert.deepEqual(outcomes(missing), ["pending", "pending"]);
    assert.equal(checkouts, 0);
    const other = await read({ baseTip: () => Promise.resolve("e".repeat(40)) });
    assert.notEqual(other.request, missing.request, "another base is another scan");

    const made = await scanHead({ store, clock, log }, requestWith());
    assert.equal(made.request, missing.request, "the scan and the reader mean the same thing");
    const stored = await read();
    assert.deepEqual(outcomes(stored), ["clean", "clean"]);
    clock.advance(25 * 3_600_000);
    const aged = await read();
    assert.deepEqual(outcomes(aged), ["clean", "pending"]);
    assert.notEqual(aged.request, missing.request, "a result that grew too old is a new scan");
    assert.equal((await read({ baseTip: () => Promise.resolve(null) })).request, undefined);
  });

  it("says not scanned, never clean, for a scan that is off or need not succeed", async () => {
    const off = settings({ scan_pull_requests: false }, { sources: [] });
    assert.deepEqual(await ask({ settings: off, repoId: null }), ["not-scanned", "not-scanned"]);
    assert.equal(checkouts, 0);
    atHead = { ok: false, reason: "error", detail: "no" };
    const lenient = settings({}, { required: false });
    assert.deepEqual(await ask({ settings: lenient }), ["clean", "not-scanned"]);
    assert.deepEqual(await ask({ settings: lenient }), ["clean", "not-scanned"]);
    assert.equal(checkouts, 2, "a failure is tried again");
  });

  it("names the other commit when the head has moved", async () => {
    const actual = "f".repeat(40);
    const answer = await scanHead(
      { store, clock, log },
      {
        ...{ threadKey: "octo-org/widgets#7", repoId: "id", pr: 7, head: HEAD },
        ...{ settings: settings(), signal: new AbortController().signal },
        baseTip: () => Promise.resolve(BASE),
        checkout: () => Promise.reject(new HeadMovedError(HEAD, actual)),
      },
    );
    assert.deepEqual(answer.secrets, { head: actual, outcome: "unreadable" });
    assert.deepEqual(answer.vulnerabilities, { head: actual, outcome: "unreadable" });
  });

  it("ends the job, without an answer, when it may not go on", async () => {
    const limited = new RateLimitedError("later", new Date(0));
    await assert.rejects(ask({ baseTip: () => Promise.reject(limited) }), RateLimitedError);
    store.failSave = new OwnershipLostError("id");
    await assert.rejects(ask(), OwnershipLostError);
    store.failSave = undefined;
    const stop = new AbortController();
    const reason = new Error("shutdown");
    await assert.rejects(
      ask({
        signal: stop.signal,
        checkout: () => {
          stop.abort(reason);
          return Promise.reject(reason);
        },
      }),
      reason,
    );
  });

  it("after the base moved, keeps only a clean result that is shown to hold, with its age", async () => {
    const moved = "e".repeat(40);
    const at = (base: string) => ({
      baseTip: () => Promise.resolve(base),
      checkout: <T>(use: (checkout: ScanCheckout) => Promise<T>) => use({ ...checkout, base }),
    });
    const scanned = () => log.events.filter((entry) => entry.name === "scan.done").length;
    await ask();
    assert.equal(scanned(), 2);
    clock.advance(23 * 3_600_000);
    same = { secrets: true, vulnerabilities: false };
    assert.deepEqual(await ask(at(moved)), ["clean", "clean"]);
    assert.equal(scanned(), 3, "only the vulnerability check ran again");
    same = new Error("the old base is gone");
    await ask(at(BASE));
    assert.equal(scanned(), 5, "a doubt scans again");
    same = { secrets: true, vulnerabilities: true };
    await ask(at(moved));
    assert.equal(scanned(), 5);
    clock.advance(25 * 3_600_000);
    await ask(at(moved));
    assert.equal(scanned(), 6, "a kept result does not get younger");
    atHead = report(vuln);
    clock.advance(25 * 3_600_000);
    assert.deepEqual(await ask(at(moved)), ["clean", "blocked"]);
    atHead = report();
    assert.deepEqual(await ask(at(BASE)), ["clean", "clean"], "a result that blocks is not kept");
    assert.equal(scanned(), 8);
  });

  describe("the scripts that CI calls", () => {
    const watched = (): SecuritySettings => ({
      ...settings(),
      riskRules: DEFAULT_RISK_RULES,
    });
    const scripts = async (overrides: Partial<HeadScanRequest> = {}) => {
      const request = requestWith({ settings: watched(), ...overrides });
      return (await scanHead({ store, clock, log }, request)).scripts;
    };

    it("are looked at only where a rule asks, and the changed ones are named", async () => {
      const without = await scanHead({ store, clock, log }, requestWith());
      assert.equal(without.scripts, undefined);
      const found = { head: HEAD, outcome: "blocked", found: ["tools/release.sh"] };
      assert.deepEqual(await scripts(), found);
      assert.deepEqual(await scripts({ checkout: null }), found, "remembered");
      const elsewhere = { baseTip: () => Promise.resolve("e".repeat(40)), checkout: null };
      assert.deepEqual(await scripts(elsewhere), { head: HEAD, outcome: "pending" });
    });

    it("are looked at again whenever the base moved: the definitions are its", async () => {
      ciFiles = { changed: ["tools/release.sh"], definitions: [] };
      assert.equal((await scripts())?.outcome, "clean");
      same = { secrets: true, vulnerabilities: true };
      const base = "e".repeat(40);
      const definitions = [{ path: "ci/build.yml", text: "run: ./tools/release.sh" }];
      const moved = await scripts({
        baseTip: () => Promise.resolve(base),
        checkout: (use) =>
          use({
            ...checkout,
            base,
            ciFiles: () => Promise.resolve({ changed: ["tools/release.sh"], definitions }),
          }),
      });
      assert.equal(moved?.outcome, "blocked");
    });

    it("are unreadable, and nothing is remembered, when they cannot be told", async () => {
      ciFiles = new Error("too large");
      assert.equal((await scripts())?.outcome, "unreadable");
      assert.equal((await scripts({ checkout: null }))?.outcome, "pending");
      assert.equal((await scripts({ repoId: null }))?.outcome, "unreadable");
    });
  });

  describe("the merges of the base branch", () => {
    const MERGE = "1".repeat(40);
    let none: boolean | Error;
    beforeEach(() => (none = false));
    const JUDGED = {
      ...{
        merge: MERGE,
        fromBase: [BASE],
        lost: ["src/a.ts"],
        settled: ["b.ts"],
        gone: ["old.ts"],
      },
    };
    const LINE = "the base added this and the head has not";
    const seenFile = (path: string): MissingFile => ({
      path,
      found: 1,
      distinctive: 4,
      missing: [`${LINE} ${path}`],
    });
    const lost: BaseMerges = {
      ...{ merges: [], unjudged: [], judged: [JUDGED] },
      found: [
        {
          merge: MERGE,
          lost: [seenFile("src/a.ts")],
          unsure: [seenFile("b.ts")],
          gone: ["old.ts"],
        },
      ],
    };
    const LOST = [
      {
        ...{ what: "lost" as const, merge: MERGE, path: "src/a.ts", found: 1, distinctive: 4 },
        missing: [`${LINE} src/a.ts`],
      },
      {
        what: "unsure" as const,
        merge: MERGE,
        path: "b.ts",
        found: 1,
        distinctive: 4,
        missing: [],
      },
      { what: "gone" as const, merge: MERGE, path: "old.ts" },
    ];
    const askMerges = async (overrides: Partial<HeadScanRequest> = {}) => {
      const hasNoMerge = () =>
        none instanceof Error ? Promise.reject(none) : Promise.resolve(none);
      const request = requestWith({
        settings: settings({ scan_pull_requests: false }, { sources: [] }),
        ...{ baseChanges: { digest: "digest-1", hasNoMerge }, ...overrides },
      });
      return (await scanHead({ store, clock, log }, request))["base-changes"];
    };

    it("are compared only where that is asked for, and what is missing is named", async () => {
      merges = lost;
      const without = await scanHead({ store, clock, log }, requestWith());
      assert.equal(without["base-changes"], undefined);
      const found = { head: HEAD, outcome: "blocked", baseChanges: LOST };
      assert.deepEqual(await askMerges(), found);
      assert.deepEqual(await askMerges({ checkout: null }), found, "remembered");
      const left = log.events.find(({ name }) => name === "scan.base-changes.lockfiles-left-out");
      assert.deepEqual(left?.fields?.["files"], ["deps.lock"]);
    });

    it("are handed what the scan of an earlier head found out about each", async () => {
      merges = lost;
      await askMerges();
      assert.deepEqual(knownThen, []);
      await askMerges({ head: "d".repeat(40) });
      assert.deepEqual(knownThen, [JUDGED]);
    });

    it("need no checkout when the code host says that there is none", async () => {
      none = true;
      const clean = { head: HEAD, outcome: "clean", baseChanges: [] };
      assert.deepEqual(await askMerges(), clean);
      assert.equal(checkouts, 0);
      assert.deepEqual(await askMerges({ checkout: null }), clean, "remembered");
    });

    it("are compared when the code host cannot say, and end the job when it asks to wait", async () => {
      none = new Error("cut off");
      merges = lost;
      assert.equal((await askMerges())?.outcome, "blocked");
      assert.equal(checkouts, 1);
      store.rows.clear();
      none = new RateLimitedError("later", new Date(0));
      await assert.rejects(askMerges(), RateLimitedError);
    });

    it("are unreadable, never lost, and nothing is remembered, when git fails", async () => {
      merges = new Error("no");
      assert.equal((await askMerges())?.outcome, "unreadable");
      assert.equal((await askMerges({ checkout: null }))?.outcome, "pending");
    });

    it("keep a clean result, with its names, when the base moved and the merges are the same", async () => {
      merges = {
        ...lost,
        found: [{ merge: MERGE, lost: [], unsure: [seenFile("b.ts")], gone: [] }],
      };
      assert.equal((await askMerges())?.outcome, "clean");
      const base = "e".repeat(40);
      const moved = {
        baseTip: () => Promise.resolve(base),
        checkout: <T>(use: (checkout: ScanCheckout) => Promise<T>) => use({ ...checkout, base }),
      };
      merges = lost;
      sameMerges = true;
      const kept = await askMerges(moved);
      assert.deepEqual([kept?.outcome, kept?.baseChanges], ["clean", LOST.slice(1, 2)]);
      sameMerges = false;
      assert.equal((await askMerges())?.outcome, "blocked");
      sameMerges = true;
      merges = { ...lost, found: [] };
      assert.equal((await askMerges(moved))?.outcome, "clean", "what blocks is compared again");
    });

    it("never logs a line that was not found", async () => {
      merges = lost;
      await askMerges();
      const text = JSON.stringify(log.events);
      assert.equal(text.includes(LINE), false);
      const finding = log.events.find(({ name }) => name === "scan.finding");
      assert.equal(finding?.fields?.["found"], 1);
      assert.equal(finding?.fields?.["distinctive"], 4);
      assert.equal(finding?.fields?.["missing"], undefined);
    });

    it("does not store a run that ran out of time, and keeps merges it already knew", async () => {
      const earlier = { ...JUDGED, merge: "2".repeat(40) };
      const id = {
        ...{ repoId: "https://forge.example#id:101", pr: 7, kind: "base-changes" as const },
        configHash: "digest-1",
      };
      await store.keep("octo-org/widgets#7", id, [earlier]);
      merges = {
        ...{ merges: [], found: [], judged: [JUDGED] },
        unjudged: [{ merge: MERGE, because: "too-long" }],
      };
      assert.equal((await askMerges())?.outcome, "unreadable");
      assert.equal((await askMerges({ checkout: null }))?.outcome, "pending");
      assert.deepEqual(await store.kept(id), [JUDGED, earlier]);
      merges = {
        ...lost,
        unjudged: [{ merge: "3".repeat(40), because: "too-long" }],
      };
      const blocked = await askMerges();
      assert.equal(blocked?.outcome, "blocked");
      assert.equal(blocked?.baseChanges?.[0]?.what, "lost");
      assert.equal((await askMerges({ checkout: null }))?.outcome, "pending", "not the answer");
    });

    it("stores a merge that cannot be judged again", async () => {
      merges = {
        ...{ merges: [], found: [], judged: [] },
        unjudged: [{ merge: MERGE, because: "no-common-commit" }],
      };
      assert.equal((await askMerges())?.outcome, "blocked");
      assert.equal((await askMerges({ checkout: null }))?.outcome, "blocked");
    });
  });

  it("keeps the two kinds of result apart", async () => {
    await ask();
    const kinds = [...store.rows.values()].map((row: ScanSubject & ScanResult) => row.kind);
    assert.deepEqual(kinds.sort(), ["secrets", "vulnerabilities"]);
  });
});
