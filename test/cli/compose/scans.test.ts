// The scans of a head on real git repositories, with a small invented audit
// tool started as a real process.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { composeScans, scanPushFor } from "../../../src/cli/compose/scans.js";
import type { ComposeScansInput } from "../../../src/cli/compose/scans.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import { minimal, widgets } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { parseConfig } from "../../../src/config/parse.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { neverGone } from "../../fakes/processHost.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { MemoryScanResultStore } from "../../fakes/scanResultStore.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { AUDIT_PRESETS } from "../../../src/security/vuln/presets.js";
import { SAMPLES } from "../../security/samples.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";

/**
 * Reports each line of deps.lock as an advisory unless audit.widget names it,
 * and writes the names of its environment variables to the file it is given.
 */
const TOOL = `
const fs = require("node:fs");
fs.appendFileSync(process.argv[2], Object.keys(process.env).join("\\n") + "\\n");
const lines = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\\r?\\n/).filter(Boolean) : [];
if (!fs.existsSync("deps.lock")) process.exit(3);
if (lines("deps.lock").includes("hang")) setInterval(() => {}, 1000);
else {
  const skip = lines("audit.widget");
  const findings = lines("deps.lock").filter((id) => !skip.includes(id)).map((id) => ({ id, level: "high" }));
  console.log(JSON.stringify({ findings }));
}
`;

describe("composeScans", () => {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let tool: string;
  let seenEnv: string;
  let host: FakeCodeHost;
  let tracker: MemoryResourceTracker;
  let store: MemoryScanResultStore;
  let log: MemoryLogger;
  let branchNo = 0;
  const token = SAMPLES.find((sample) => sample.ruleId === "github-token");
  assert.ok(token !== undefined);

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
    tool = path.join(root.dir, "widget-audit.cjs");
    seenEnv = path.join(root.dir, "env.txt");
    await writeFile(tool, TOOL, "utf8");
    await origin.commit("main", { "deps.lock": "OLD-1\n", "audit.widget": "" }, "dependencies");
  });
  beforeEach(() => {
    host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, {
      cloneUrl: () => origin.url,
      branchHead: (_repo: unknown, branch: string) =>
        root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: origin.url }),
    });
    tracker = new MemoryResourceTracker();
    store = new MemoryScanResultStore(systemClock);
    log = new MemoryLogger();
  });
  after(async () => {
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
    assert.deepEqual(await readdir(path.join(roots.hostRoot, "jobs")), []);
    await root.dispose();
  });

  const configWith = (security: Raw) => {
    const base = minimal();
    return parseConfig({ ...base, defaults: { ...(base["defaults"] as Raw), security } });
  };
  const audited = (timeout = "60s", run?: readonly string[]): Raw => ({
    vulnerabilities: {
      sources: [
        {
          ...{ type: "command", name: "audit", run: run ?? [process.execPath, tool, seenEnv] },
          mapping: { items: "findings.*", id: "id", severity: "level" },
          ...{ timeout, config_files: ["audit.widget"] },
        },
      ],
    },
  });
  const compose = (security: Raw, overrides: Partial<ComposeScansInput> = {}) =>
    composeScans({
      config: configWith(security),
      db: undefined as never,
      fence: unfenced("the store is a fake"),
      forges: { get: () => guardWrites(host, () => "shadow", { log }) },
      ...{ tracker, clock: systemClock, log, hostname: "host-a", identity: TEST_IDENTITY, roots },
      platform: process.platform,
      leaseKeyOf: () => "https://forge.example#id:101",
      env: { ...process.env, WIDGET_API_TOKEN: "invented", HAIL_APP_KEY: "invented" },
      boundaries: { store },
      ...overrides,
    });

  /** Pushes a branch with one commit per entry and returns its pull request. */
  const pullWith = async (...commits: Record<string, string>[]): Promise<PullRequest> => {
    const headBranch = `topic-${String((branchNo += 1))}`;
    await origin.branch(headBranch, "main");
    for (const files of commits) await origin.commit(headBranch, files, "change");
    const headSha = await root.git.text(["rev-parse", headBranch], { cwd: origin.url });
    return host.addPr({ slug: "octo-org/widgets", headBranch, headSha });
  };
  const job = (signal = new AbortController().signal) => ({
    ...{ threadKey: "octo-org/widgets#7", jobId: "job-1", signal },
  });

  /** Everything a scan created is gone, on disk and in the ledger. */
  const nothingLeft = async (): Promise<void> => {
    const active = [...tracker.rows.values()].filter((row) => row.state === "active");
    assert.deepEqual(active, []);
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
  };

  it("finds a secret that only an earlier commit of the pull request holds", async () => {
    const scans = await compose({});
    const pull = await pullWith({ "src/a.ts": `${token.line}\n` }, { "src/a.ts": "clean\n" });
    const answer = await scans.runScans(pull, job());
    const { found, ...rest } = answer.secrets;
    assert.deepEqual(rest, { head: pull.headSha, outcome: "blocked" });
    assert.match(
      found?.join() ?? "",
      /^- src\/a\.ts:1 \[github-token\] [^,]* \(commit [0-9a-f]{12}\)$/u,
    );
    assert.deepEqual(answer.vulnerabilities, { head: pull.headSha, outcome: "not-scanned" });
    assert.ok(!JSON.stringify([log.events, [...store.rows.values()]]).includes(token.secret));
    await nothingLeft();
  });

  it("does not let a pull request allow its own secret", async () => {
    const allow = { path: "src/**", rule: "github-token", reason: "invented" };
    const change = {
      "src/a.ts": `${token.line} // hail:allow-secret github-token\n`,
      "hail.config.yaml": JSON.stringify({ defaults: { security: { secret_scan: { allow } } } }),
    };
    const pull = await pullWith(change);
    assert.equal((await (await compose({})).runScans(pull, job())).secrets.outcome, "blocked");
    const operator = await compose({ secret_scan: { allow: [allow] } });
    assert.equal((await operator.runScans(pull, job())).secrets.outcome, "clean");
  });

  it("blocks an introduced vulnerability and not one the base has, and ignores a changed ignore list", async () => {
    const scans = await compose(audited());
    const same = await pullWith({ "src/a.ts": "one\n" });
    assert.equal((await scans.runScans(same, job())).vulnerabilities.outcome, "clean");
    const adds = await pullWith({ "deps.lock": "OLD-1\nNEW-1\n", "audit.widget": "NEW-1\n" });
    assert.equal((await scans.runScans(adds, job())).vulnerabilities.outcome, "blocked");
    const names = (await readFile(seenEnv, "utf8")).split("\n");
    for (const name of ["WIDGET_API_TOKEN", "HAIL_APP_KEY"]) assert.ok(!names.includes(name), name);
    await nothingLeft();
  });

  it("does not blame a pull request for what the base fixed after it began", async () => {
    const scans = await compose(audited());
    const pull = await pullWith({ "src/b.ts": "two\n" });
    await origin.commit("main", { "deps.lock": "" }, "update a dependency");
    try {
      assert.equal((await scans.runScans(pull, job())).vulnerabilities.outcome, "clean");
    } finally {
      await origin.commit("main", { "deps.lock": "OLD-1\n" }, "back");
    }
  });

  it("is unreadable when the tool is missing, hangs or has nothing to read", async () => {
    const pull = await pullWith({ "src/a.ts": "three\n" });
    const missing = await compose(audited("60s", ["widget-audit-that-is-not-installed"]));
    assert.equal((await missing.runScans(pull, job())).vulnerabilities.outcome, "unreadable");
    const hanging = await pullWith({ "deps.lock": "hang\n" });
    const slow = await compose(audited("3s"));
    assert.equal((await slow.runScans(hanging, job())).vulnerabilities.outcome, "unreadable");
    assert.equal(store.rows.size, 2, "only the secret scans are remembered");
    await nothingLeft();
  });

  it("keeps the checkout while an audit that could not be ended may still use it", async () => {
    const pull = await pullWith({ "src/a.ts": "still\n" });
    const boundaries = { store, host: neverGone(createNodeProcessHost()) };
    const scans = await compose(audited(), { boundaries });
    assert.equal((await scans.runScans(pull, job())).vulnerabilities.outcome, "unreadable");
    const rows = tracker.active();
    const checkouts = rows.filter(({ kind }) => kind === "workspace");
    assert.equal(checkouts.length, 2);
    assert.ok(rows.some(({ kind }) => kind === "process"));
    for (const { owner } of rows) assert.deepEqual(owner, { kind: "job", id: "job-1" });
    for (const { locator } of checkouts) await rm(locator, { recursive: true });
  });

  it("never runs a program that the pull request brings along", async () => {
    const ran = path.join(root.dir, "planted-ran.txt");
    const planted = `#!/bin/sh\necho x > "${ran}"\necho '{"findings":{}}'\n`;
    const names = ["widget-audit", "widget-audit.exe", "widget-audit.cmd", "node.exe"];
    const pull = await pullWith(Object.fromEntries(names.map((name) => [name, planted])));
    for (const PATH of [`.${path.delimiter}`, "", roots.workRoot]) {
      const scans = await compose(audited("60s", ["widget-audit"]), { env: { PATH } });
      assert.equal((await scans.runScans(pull, job())).vulnerabilities.outcome, "unreadable");
    }
    assert.ok(log.events.some((entry) => entry.name === "scan.program-missing"));
    await assert.rejects(readFile(ran), "the planted program did not run");
    await nothingLeft();
  });

  it("names the new head when the head moved before the scan", async () => {
    const scans = await compose({});
    const pull = await pullWith({ "src/a.ts": "four\n" });
    const moved = await origin.commit(pull.headBranch, { "src/a.ts": "five\n" }, "a push");
    assert.deepEqual((await scans.runScans(pull, job())).secrets, {
      head: moved,
      outcome: "unreadable",
    });
    await nothingLeft();
  });

  it("reads stored results on any worker, and scans only where there is a workspace", async () => {
    const pull = await pullWith({ "src/a.ts": "six\n" });
    const short = await compose({}, { roots: undefined as never });
    const full = await compose({});
    for (const source of [short, full]) {
      assert.equal((await source.scans(pull)).secrets.outcome, "pending");
    }
    assert.equal(store.rows.size, 0, "reading scans nothing");
    await assert.rejects(short.runScans(pull, job()), /no workspace/u);
    await full.runScans(pull, job());
    assert.equal((await short.scans(pull)).secrets.outcome, "clean");
  });

  it("keeps a clean result when the base moves forward, and scans again when it was force-pushed", async () => {
    const scans = await compose(audited());
    await origin.branch("release", "main");
    await origin.branch("topic-release", "release");
    const headSha = await origin.commit("topic-release", { "src/r.ts": "one\n" }, "change");
    const pull = host.addPr({
      ...{ slug: "octo-org/widgets", headBranch: "topic-release", headSha },
      baseBranch: "release",
    });
    const count = (name: string) => log.events.filter((entry) => entry.name === name).length;
    const outcomes = async () => {
      const { secrets, vulnerabilities } = await scans.runScans(pull, job());
      return [secrets.outcome, vulnerabilities.outcome];
    };
    assert.deepEqual(await outcomes(), ["clean", "clean"]);
    assert.deepEqual([count("scan.done"), count("scan.kept")], [2, 0]);

    await origin.commit("release", { "src/other.ts": "two\n" }, "somebody else's change");
    assert.equal((await scans.scans(pull)).secrets.outcome, "pending", "the gate waits for it");
    assert.deepEqual(await outcomes(), ["clean", "clean"]);
    assert.deepEqual([count("scan.done"), count("scan.kept")], [2, 2]);
    assert.equal((await scans.scans(pull)).secrets.outcome, "clean");

    const cwd = origin.seed;
    await root.git.run(["checkout", "--quiet", "-B", "release", "main"], { cwd });
    const files = { "src/other.ts": "three\n" };
    await commitFiles(root.git, cwd, files, "instead of it");
    await root.git.run(["push", "--quiet", "--force", "origin", "HEAD:refs/heads/release"], {
      cwd,
    });
    assert.deepEqual(await outcomes(), ["clean", "clean"]);
    assert.deepEqual([count("scan.done"), count("scan.kept")], [4, 2], "both ran again");
    await nothingLeft();
  });

  it("accepts every ready-made audit format, and one with a mapping of its own", async () => {
    for (const name of Object.keys(AUDIT_PRESETS)) {
      const source = { type: "command", name, run: ["widget-audit"], format: name };
      await compose({ vulnerabilities: { sources: [source] } });
    }
    await compose(audited("60s"));
  });

  it("refuses at start what it could not honour", async () => {
    for (const run of [["./scripts/audit"], ["tools/audit"]]) {
      await assert.rejects(compose(audited("60s", run)), ComposeError);
    }
    const unknown = { secret_scan: { allow: [{ rule: "no-such-rule", reason: "x" }] } };
    await assert.rejects(compose(unknown), ComposeError);
  });

  it("checks a push with the operator's rules, whether or not pull requests are scanned", () => {
    const base = minimal();
    const security = { secret_scan: { scan_pull_requests: false } };
    const repo = widgets({ ...base, defaults: { ...(base["defaults"] as Raw), security } });
    const scanPush = scanPushFor(repo.security);
    const add = (line: string): string =>
      `commit ${"a".repeat(40)}\n\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+${line}\n`;
    assert.deepEqual(scanPush(add("clean")), { push: true });
    assert.equal(scanPush(add(token.line)).push, false);
    assert.equal(scanPush(add("clean").slice(0, -7)).push, false, "cut off");
  });
});
