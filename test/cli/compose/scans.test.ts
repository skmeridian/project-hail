// The scans of a head on real git repositories, with a small invented audit
// tool started as a real process.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { composeScans, scanPushFor } from "../../../src/cli/compose/scans.js";
import type { ComposeScansInput } from "../../../src/cli/compose/scans.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { isAuditInput } from "../../../src/cli/compose/unpushedVulns.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import type { ShadowCommit } from "../../../src/core/shadowCommits.js";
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
import { bundleCommit } from "../../../src/workspace/commitBundle.js";
import { SAMPLES } from "../../security/samples.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { makeHostRig } from "../../workspace/support/rig.js";
import type { HostRig } from "../../workspace/support/rig.js";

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
  let rig: HostRig;
  let kept: Map<string, ShadowCommit>;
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
    rig = await makeHostRig(root, origin, "fixes");
  });
  beforeEach(() => {
    kept = new Map();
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
      shadowCommits: { read: (_key, sha) => Promise.resolve(kept.get(sha) ?? null) },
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

  it("compares the merges of the base that a person made, without the lockfiles", async () => {
    const parsed = configWith({ secret_scan: { scan_pull_requests: false } });
    const lockfile = { path: "deps.lock", regenerate: ["widget", "lock"], timeout: "10m" };
    const withLockfile = Object.entries(parsed.repos).map(([slug, repo]) => [
      slug,
      { ...repo, sync: { ...repo.sync, lockfiles: [lockfile] } },
    ]);
    const config = { ...parsed, repos: Object.fromEntries(withLockfile) as typeof parsed.repos };
    const scans = await compose({}, { config });
    const pull = await pullWith({ "src/own.ts": "own\n" });
    await origin.commit("main", { "src/base.ts": "base\n", "deps.lock": "OLD-1\nOLD-2\n" }, "base");
    const at = { cwd: origin.url, identity: TEST_IDENTITY };
    const base = await root.git.text(["rev-parse", "main"], at);
    // The tree of the branch alone: everything the base did is left out.
    const parents = ["-p", pull.headSha, "-p", base];
    const tree = `${pull.headSha}^{tree}`;
    const merge = await root.git.text(["commit-tree", ...parents, "-m", "merge", tree], at);
    await root.git.run(["update-ref", `refs/heads/${pull.headBranch}`, merge], at);
    const { headBranch } = pull;
    const merged = host.addPr({ slug: "octo-org/widgets", headBranch, headSha: merge });
    host.prs.commits = () => Promise.reject(new Error("cut off"));
    const answer = (await scans.runScans(merged, job()))["base-changes"];
    assert.deepEqual(answer, {
      ...{ head: merge, outcome: "blocked" },
      baseChanges: [
        {
          what: "lost",
          merge,
          path: "src/base.ts",
          found: 0,
          distinctive: 1,
          missing: ["base"],
        },
      ],
    });
    assert.deepEqual((await scans.scans(merged))["base-changes"], answer);
    await nothingLeft();
  });

  it("compares merges of the base in report mode, and not when Hail does not merge", async () => {
    const parsed = configWith({ secret_scan: { scan_pull_requests: false } });
    const changed = (patch: {
      mode?: "off";
      mergeMode?: "dry-run" | "manual";
      lost?: "report";
    }) => {
      const repos = Object.fromEntries(
        Object.entries(parsed.repos).map(([slug, repo]) => [
          slug,
          {
            ...repo,
            ...(patch.mode === undefined ? {} : { mode: patch.mode }),
            merge: {
              ...repo.merge,
              ...(patch.mergeMode === undefined ? {} : { mode: patch.mergeMode }),
              ...(patch.lost === undefined ? {} : { lost_base_changes: patch.lost }),
            },
          },
        ]),
      );
      return { ...parsed, repos: repos as typeof parsed.repos };
    };
    const pull = await pullWith({ "src/own.ts": "own\n" });
    const report = await compose({}, { config: changed({ lost: "report" }) });
    assert.equal((await report.scans(pull))["base-changes"]?.outcome, "pending");
    const dry = await compose({}, { config: changed({ mergeMode: "dry-run" }) });
    assert.equal((await dry.scans(pull))["base-changes"], undefined);
    const manual = await compose({}, { config: changed({ mergeMode: "manual" }) });
    assert.equal((await manual.scans(pull))["base-changes"], undefined);
    const off = await compose({}, { config: changed({ mode: "off" }) });
    assert.equal((await off.scans(pull))["base-changes"], undefined);
  });

  /** A fix of shadow mode on top of `pull`: made in another checkout, kept as a bundle, pushed nowhere. */
  const storedFix = async (pull: PullRequest, files: Record<string, string>): Promise<string> => {
    const lease = await rig.checkout(pull.headBranch, pull.headSha);
    try {
      await commitFiles(root.git, lease.workspace.path, files, "a fix");
      const headSha = await rig.host.head(lease.workspace);
      const commit = { headSha, remoteSha: pull.headSha };
      const bundle = await bundleCommit(root.git, lease.workspace, commit, { maxBytes: 100_000 });
      assert.ok(bundle !== "too-large");
      kept.set(headSha, { ...bundle, parentSha: pull.headSha });
      return headSha;
    } finally {
      await lease.release();
    }
  };

  it("checks a stored fix that the code host never saw, and stores no result for it", async () => {
    const { unpushedVulns } = await compose(audited());
    const pull = await pullWith({ "src/a.ts": "one\n", "deps.lock": "OLD-1\nNEW-1\n" });
    const adds = await storedFix(pull, { "deps.lock": "OLD-1\nNEW-1\nNEW-2\n" });
    const removes = await storedFix(pull, { "deps.lock": "OLD-1\n" });
    assert.equal(await unpushedVulns.run(pull, adds, job()), "blocked");
    assert.equal(await unpushedVulns.run(pull, removes, job()), "clean", "not that of its parent");
    const done = log.events.filter(({ name }) => name === "scan.done");
    assert.deepEqual(
      done.map(({ fields }) => [fields?.["head"], fields?.["outcome"]]),
      [
        [adds, "blocked"],
        [removes, "clean"],
      ],
    );
    assert.equal(store.rows.size, 0);
    assert.deepEqual(host.writes(), []);
    await nothingLeft();
  });

  it("is no result for a stored fix that is damaged, gone or of another head, or a tool that fails", async () => {
    const { unpushedVulns } = await compose(audited());
    const pull = await pullWith({ "src/a.ts": "one\n" });
    const fix = await storedFix(pull, { "src/a.ts": "two\n" });
    const good = kept.get(fix);
    assert.ok(good !== undefined);
    assert.equal(await unpushedVulns.run(pull, "f".repeat(40), job()), "gone");
    kept.set(fix, { ...good, remoteSha: "e".repeat(40) });
    assert.equal(await unpushedVulns.run(pull, fix, job()), "gone");
    kept.set(fix, { ...good, bundle: good.bundle.slice(0, -20) });
    assert.equal(await unpushedVulns.run(pull, fix, job()), "gone");
    kept.set(fix, good);
    const missing = await compose(audited("60s", ["widget-audit-that-is-not-installed"]));
    assert.equal(await missing.unpushedVulns.run(pull, fix, job()), "unreadable");
    await origin.commit(pull.headBranch, { "src/a.ts": "three\n" }, "a push");
    assert.equal(await unpushedVulns.run(pull, fix, job()), "moved");
    const short = await compose(audited(), { roots: undefined as never });
    await assert.rejects(short.unpushedVulns.run(pull, fix, job()), /no workspace/u);
    await nothingLeft();
  });

  it("takes over the result of the pushed head only when it knows every changed file", async () => {
    const pull = await pullWith({ "src/a.ts": "one\n" });
    const same = async (files: readonly string[] | null, count = files?.length ?? 0) => {
      const rows =
        files === null ? [] : [{ files: files.map((file) => ({ path: file })), file_count: count }];
      const db = { query: () => Promise.resolve({ rows, rowCount: rows.length }) } as never;
      const { unpushedVulns } = await compose(audited(), { db });
      return unpushedVulns.sameInput("octo-org/widgets#7", "f".repeat(40), pull.headSha);
    };
    assert.equal(await same(["README.md", "docs/deps.MD", "docs/press.png"]), true);
    assert.equal(await same(["README.md", "tools/package.json"]), false);
    assert.equal(await same(["README.md"], 501), false, "the list was cut");
    assert.equal(await same(null), false, "nothing is on record");
    // Nobody has to list a lockfile: also one of a tool that does not exist yet is an input.
    for (const file of ["Pipfile.lock", "bun.lock", "gradle.lockfile", "docs/constraints.txt"]) {
      assert.equal(await same(["README.md", file]), false, file);
    }
    for (const file of ["widget-press.lock", "src/a.ts", "Makefile", "a.md/go.mod", "x.md.lock"]) {
      assert.ok(isAuditInput(file), file);
    }
  });

  it("has settings for a stored fix only where an audit command is configured", async () => {
    const { repo } = (await pullWith({ "src/a.ts": "one\n" })).ref;
    assert.equal((await compose({})).unpushedVulns.settingsOf(repo), null);
    const one = (await compose(audited())).unpushedVulns.settingsOf(repo);
    const other = (await compose(audited("61s"))).unpushedVulns.settingsOf(repo);
    assert.ok(one !== null && one.maxAgeMs > 0);
    assert.notEqual(one.config, other?.config);
  });

  it("finds a changed script that the base branch's CI calls, whatever the pull request makes of the CI file", async () => {
    const ci = ".github/workflows/ci.yml";
    await origin.commit("main", { [ci]: "run: ./tools/release.sh\n" }, "ci");
    const composed = await compose({
      risky_changes: [{ id: "ci", paths: [".github/**"], action: "require-approval" }],
    });
    const pull = await pullWith({ "tools/release.sh": "echo new\n", [ci]: "run: nothing\n" });
    const { scripts } = await composed.runScans(pull, job());
    assert.deepEqual([scripts?.outcome, scripts?.found], ["blocked", ["tools/release.sh"]]);
    assert.deepEqual((await composed.scans(pull)).scripts, scripts);
    const other = await pullWith({ "docs/a.md": "text\n" });
    assert.equal((await composed.runScans(other, job())).scripts?.outcome, "clean");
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
    const remembered = [...store.rows.values()].map((row) => row.kind).sort();
    assert.deepEqual(
      remembered,
      ["base-changes", "base-changes", "secrets", "secrets"],
      "an unreadable vulnerability scan is not remembered",
    );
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
