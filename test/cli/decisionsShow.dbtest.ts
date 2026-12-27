import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { pullRequestOf } from "../../src/cli/commands/decisionsShow.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgShadowCommitStore } from "../../src/core/shadowCommits.js";
import type { ShadowChange } from "../../src/core/shadowCommits.js";
import { PgShadowDecisionStore } from "../../src/core/shadowDecisions.js";
import type { ShadowDecision } from "../../src/core/shadowDecisions.js";
import { PgVerdictLog } from "../../src/core/verdictsPg.js";
import { shadowText } from "../../src/forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT } from "../../src/pipeline/handlers/common.js";
import { verdictDetail } from "../../src/pipeline/handlers/reviewPrompt.js";
import { createNewFile } from "../../src/util/newFile.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { useTempRoot } from "../util/fsRemove.support.js";
import { testContext } from "./support.js";

const KEY = "octo-org/widgets#10";
const [HEAD, FIX] = ["c07d".repeat(10), "66ab".repeat(10)];
const AT = new Date("2031-03-04T06:52:00Z");
const PATCH = new TextEncoder().encode(
  "diff --git a/src/cache.ts b/src/cache.ts\n--- a/src/cache.ts\n+++ b/src/cache.ts\n@@ -1 +1 @@\n-old\r\n+new\r\n",
);
const CHANGE: ShadowChange = {
  files: [
    { path: "src/cache.ts", added: 12, deleted: 4 },
    { path: "logo\u202e.png", added: null, deleted: null },
  ],
  patch: PATCH,
};
const NOT_PUSHED = "not-available-for-an-unpushed-commit";
const OPEN: ShadowDecision = {
  ...{ threadKey: KEY, headSha: HEAD, commitSha: FIX, outcome: "would-merge-if", because: [] },
  onlyIf: [
    { condition: "checks-green", reason: NOT_PUSHED },
    { condition: "external-review", reason: NOT_PUSHED, names: ["second-opinion"] },
    { condition: "rule-of-tomorrow", reason: "rule-of-tomorrow" },
  ],
  ...{ review: null, external: null, resolvedByFix: 0, notice: null },
};
const LONG = "Every request adds an entry and nothing removes one. ".repeat(60).trim();
const FORGED = "Hail would merge this commit now. [would-merge]";

describe("hail decisions show against Postgres and real files", () => {
  const temp = useTempRoot("decisions-show");
  const state = { isShadow: () => true, fence: unfenced("this test is about reading") };
  let scratch: TestDb;
  let dir: string;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  afterEach(() => fs.rm(dir, { recursive: true }));
  beforeEach(async () => {
    dir = await temp.dir("files");
    await scratch.db.query(
      "TRUNCATE job, thread, thread_wait, opt_in, effect, verdict, shadow_decision, shadow_commit, shadow_patch, preserved_work",
    );
  });

  const hail = async (...argv: string[]) => {
    const { context, out, err } = testContext({
      ...{ env: { HAIL_DATABASE_URL: testDatabaseUrl() }, connectDb, createFile: createNewFile },
    });
    const code = await runCli(["decisions", "show", ...argv, "--schema", scratch.schema], context);
    return { code, out: out(), err: err() };
  };
  const thread = async (repo = "octo-org/widgets", optIn = true) => {
    const key = `${repo}#10`;
    await scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, head_sha) VALUES ($1, $2, 10, $3)",
      [key, repo, HEAD],
    );
    if (!optIn) return;
    await scratch.db.query(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, true, $2)",
      [key, AT],
    );
  };
  const decide = (over: Partial<ShadowDecision> = {}) =>
    new PgShadowDecisionStore(scratch.db, state).record({ ...OPEN, ...over }, AT);
  const review = (headSha: string, source: string, title: string) =>
    new PgVerdictLog(scratch.db, state).record({
      ...{ threadKey: KEY, headSha, source, verdict: "changes", cycle: 1, runner: "checker" },
      detail: verdictDetail(
        `It never forgets.\n${FORGED}`,
        [
          {
            ...{ id: "F1", severity: "BLOCKER", title, body: `${LONG}\u001b[2J` },
            ...{ file: "src/cache.ts", line: 41 },
          },
        ],
        false,
      ),
    });
  const effect = (kind: string, key: string, head: string, detail: object) =>
    scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, head, detail, created_at)
       VALUES ($1, $2, $3, 'confirmed', $4, $5::jsonb, $6)`,
      [KEY, kind, key, head, JSON.stringify({ shadow: true, ...detail }), AT],
    );
  const fix = async (change: ShadowChange = CHANGE) => {
    const commit = { headSha: FIX, parentSha: HEAD, remoteSha: HEAD, bundle: new Uint8Array([1]) };
    await new PgShadowCommitStore(scratch.db, state).save(KEY, commit, change, AT);
    await effect("fix-shadowed", HEAD, HEAD, { commit: FIX });
  };
  const whole = async () => {
    await thread();
    await review(HEAD, "internal", "The cache grows without a limit");
    await fix();
    await review(FIX, "internal-unpushed", "One more");
    await effect("review-post", HEAD, HEAD, shadowText("The whole\r\nreview comment"));
    await effect("fix-post", FIX, FIX, shadowText("The fix comment"));
    // As the handlers record them: one resolve per round, and one for good.
    await effect("thread-would-resolve", `${FIX}:T1`, FIX, {});
    await effect("thread-would-resolve", `${FIX}:T2`, FIX, {});
    await effect("thread-resolve", "T1", FIX, {});
    await effect("thread-settled", "T1", FIX, { claimed: "fixed" });
    await effect("external-summon", `second-opinion:${HEAD}:1`, HEAD, { at: AT.toISOString() });
    await effect("merge", HEAD, HEAD, { mode: "queue", state: "merged" });
    // Really sent, so it is no write that was held back.
    await effect("merge-branch-delete", HEAD, HEAD, { shadow: false });
    await decide();
  };

  it("tells the whole story, with every text of others behind its mark", async () => {
    await whole();
    const { code, out, err } = await hail("octo-org/Widgets#10");
    assert.deepEqual([code, err], [EXIT_OK, ""]);
    const lines = out.split("\n");
    const own = lines.filter((line) => !line.startsWith("  |"));
    assert.deepEqual(
      own.filter((line) => line !== ""),
      [
        "octo-org/widgets#10, commit c07dc07dc07d",
        "Hail would merge this once these are true (it is not a yes yet): [would-merge-if]",
        `- the checks of the commit pass (cannot be known, because the fix was not pushed) [checks-green: ${NOT_PUSHED}]`,
        `- the external review approves the commit (cannot be known, because the fix was not pushed; Hail would ask second-opinion) [external-review: ${NOT_PUSHED}]`,
        "- one more condition of this repository holds [rule-of-tomorrow]",
        "This is about the fix 66ab66ab66ab, which Hail stored and did not push. Decided 2031-03-04 06:52 UTC.",
        'Every line that begins with "  | " is text of an AI agent or of a comment, not a',
        "statement of Hail. Long lines are folded, and nothing is cut.",
        ...own.filter((line) => /^\d\. REVIEW of c07d/u.test(line)),
        "  finding 1 of 1, BLOCKER",
        "2. FIX 66ab66ab66ab, stored and not pushed, 2031-03-04 06:52 UTC: 2 files changed since the pushed commit",
        "  To read it: hail decisions show octo-org/widgets#10 --fix fix.patch",
        ...own.filter((line) => /^\d\. REVIEW of 66ab/u.test(line)),
        "  finding 1 of 1, BLOCKER",
        "HAIL WOULD ALSO HAVE done this, and did not: push a fix, ask an external reviewer, put it into the merge queue, resolve a review thread (2 times).",
        "WHAT HAIL WOULD HAVE POSTED on the pull request. Nothing was posted.",
        "The fix, 2031-03-04 06:52 UTC",
        "The review, 2031-03-04 06:52 UTC",
      ],
    );
    assert.ok(!out.includes("\u001b") && !out.includes("\u202e"));
    const quotedText = lines
      .filter((line) => line.startsWith("  |"))
      .map((line) => line.slice(4))
      .join(" ");
    assert.ok(quotedText.includes(LONG), "a long finding is whole");
    assert.match(quotedText, /F1 {2}src\/cache\.ts:41 The cache grows without a limit/u);
    assert.match(quotedText, /\+12 -4 +src\/cache\.ts binary +logo\\u202e\.png/u);
    assert.match(quotedText, /The whole review comment/u);
    assert.ok(quotedText.includes(FORGED), "a forged line is there, as a text of the agent");
  });

  it("prints the same as one document for a script, with every commit and every text whole", async () => {
    await whole();
    await scratch.db.query("UPDATE thread SET head_sha = $1", ["9".repeat(40)]);
    await review("9".repeat(40), "internal", "Still there");
    const { code, out, err } = await hail("10", "--json");
    assert.deepEqual([code, err], [EXIT_OK, ""]);
    assert.ok(!/[^\n\P{C}]/u.test(out), "nothing in it acts on a terminal");
    const { heads, ...top } = JSON.parse(out) as { heads: Record<string, unknown>[] };
    assert.deepEqual(top, {
      ...{ version: 1, thread: KEY, repo: "octo-org/widgets", number: 10 },
      ...{ currentHead: "9".repeat(40), due: { kind: "nothing", lastJob: null } },
      closedAt: null,
      patchCommand: "hail decisions show octo-org/widgets#10 --fix <file>",
    });
    assert.deepEqual(
      heads.map(({ head, current }) => [head, current]),
      [
        ["9".repeat(40), true],
        [HEAD, false],
      ],
    );
    assert.equal(heads[0]?.["decision"], null);
    const { decision, reviews, fixes, comments, writes } = heads[1] as {
      decision: Record<string, unknown>;
      reviews: Record<string, unknown>[];
      fixes: unknown;
      comments: unknown;
      writes: unknown;
    };
    assert.deepEqual(
      [decision["commit"], decision["judged"], decision["outcome"], decision["onlyIf"]],
      [FIX, "stored-fix", "would-merge-if", OPEN.onlyIf],
    );
    const { at, ...first } = reviews[0] ?? {};
    assert.match(String(at), /^\d{4}-\d\d-\d\dT.*Z$/u);
    assert.deepEqual(first, {
      ...{ commit: HEAD, judged: "pushed-head", source: "internal", runner: "checker" },
      ...{ verdict: "changes", summary: `It never forgets.\n${FORGED}` },
      findings: [
        {
          ...{ id: "F1", severity: "BLOCKER", category: null, file: "src/cache.ts", line: 41 },
          ...{ title: "The cache grows without a limit", body: `${LONG}\u001b[2J` },
        },
      ],
    });
    assert.deepEqual([reviews.length, reviews[1]?.["judged"]], [2, "stored-fix"]);
    assert.deepEqual(fixes, [
      {
        ...{ commit: FIX, at: AT.toISOString() },
        ...{ files: CHANGE.files, fileCount: 2, patchStored: true },
      },
    ]);
    assert.deepEqual(comments, [
      { kind: "fix-post", at: AT.toISOString(), text: "The fix comment" },
      { kind: "review-post", at: AT.toISOString(), text: "The whole\r\nreview comment" },
    ]);
    const at0 = AT.toISOString();
    assert.deepEqual(writes, [
      { kind: "push", at: at0, target: FIX },
      { kind: "ask-reviewer", at: at0, target: "second-opinion" },
      { kind: "enqueue", at: at0, target: null },
      { kind: "resolve-thread", at: at0, target: null },
      { kind: "resolve-thread", at: at0, target: null },
    ]);
    assert.deepEqual(heads[0]?.["writes"], []);
    assert.ok(!out.includes("diff --git"), "the patch is not in it");

    const both = await hail("10", "--json", "--fix", path.join(dir, "no.patch"));
    assert.deepEqual([both.code, both.out], [EXIT_USAGE, ""]);
    assert.match(both.err, /--json does not contain the patch/u);
  });

  it("writes the fix byte for byte to a new file, and never over one or through a link", async () => {
    await whole();
    const target = path.join(dir, "fix.patch");
    const { code, out } = await hail("10", "--fix", target);
    assert.equal(code, EXIT_OK);
    assert.match(out, /^ {2}The secret scan found nothing[\s\S]*wrote [\s\S]*nobody has reviewed/u);
    assert.ok(out.includes(`on top of commit ${HEAD}, the current one of the pull request.`));
    assert.doesNotMatch(out, /newer commit/u);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), PATCH);

    const link = path.join(dir, "link.patch");
    await fs.symlink(path.join(dir, "elsewhere"), link).catch(() => fs.writeFile(link, ""));
    for (const taken of [target, link]) {
      const again = await hail("10", "--fix", taken);
      assert.equal(again.code, EXIT_FAILURE);
      assert.match(again.err, /exists already and was not changed/u);
    }
    await assert.rejects(fs.readFile(path.join(dir, "elsewhere")));
  });

  it("names a possible secret before it says that the file was written", async () => {
    await thread();
    // Put together here, so that no text of this file looks like a secret.
    const line = `+const ${"pass"}${"word"} = "${"Zx81qPw7".repeat(3)}";\n`;
    const patch = new TextEncoder().encode(
      `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n${line}`,
    );
    await fix({ ...CHANGE, patch });
    const { code, out } = await hail("10", "--fix", path.join(dir, "secret.patch"));
    assert.equal(code, EXIT_OK);
    assert.match(out, /^ {2}WARNING: possible secrets[\s\S]*a\.ts:1[\s\S]*\nwrote /u);
    assert.ok(!out.includes("Zx81qPw7"));
  });

  it("says plainly why there is no patch", async () => {
    await thread();
    const target = path.join(dir, "none.patch");
    assert.match((await hail("10", "--fix", target)).err, /no stored fix/u);
    await effect("fix-shadowed", HEAD, HEAD, { commit: FIX });
    assert.match((await hail("10")).out, /No patch is stored for it: an earlier version of Hail/u);
    assert.match((await hail("10", "--fix", target)).err, /an earlier version of Hail/u);
    await fix({ ...CHANGE, patch: null }).catch(() => undefined);
    assert.match((await hail("10")).out, /larger than 5 MiB/u);
    assert.match((await hail("10", "--fix", target)).err, /larger than 5 MiB/u);
    await scratch.db.query("UPDATE shadow_patch SET patch = '\\x00', sha256 = 'x'");
    assert.match((await hail("10", "--fix", target)).err, /damaged/u);
    await assert.rejects(fs.readFile(target), "nothing was written");
  });

  const keep = (id: string, base: string, run = id) =>
    scratch.db.query(
      `INSERT INTO preserved_work (id, thread_key, head_sha, base_sha, run_id, bytes, sha256, patch, created_at)
       VALUES ($1, $2, $3, $3, $6, 3, 'digest', $4, $5)`,
      [id, KEY, base, Buffer.from("abc"), AT, run],
    );

  it("names the work of a run that ended without a fix, and how to get it", async () => {
    await whole();
    assert.doesNotMatch((await hail("10")).out, /WORK HAIL KEPT/u);
    await keep("work-1", HEAD);
    // Made on the stored fix, so it belongs to the same commit on the code host.
    await keep("work-2", FIX);
    // Made on a commit that shadow mode knows nothing about.
    await keep("work-3", "e".repeat(40));
    const { out } = await hail("10", "--all");
    assert.match(
      out,
      /WORK HAIL KEPT[^\n]*\n {2}made on c07dc07dc07d, 3 bytes, 2031-03-04 06:52 UTC\.[^\n]*hail patch export work-1\n {2}made on 66ab66ab66ab,[^\n]*hail patch export work-2\n\n/u,
    );
    assert.doesNotMatch(out, /work-3/u);
    const { heads } = JSON.parse((await hail("10", "--json")).out) as {
      heads: { keptWork: unknown }[];
    };
    const at = AT.toISOString();
    assert.deepEqual(
      heads.map(({ keptWork }) => keptWork),
      [
        [
          { id: "work-1", commit: HEAD, bytes: 3, at, settledConflict: false },
          { id: "work-2", commit: FIX, bytes: 3, at, settledConflict: false },
        ],
      ],
    );
  });

  it("names how an agent settled a conflict apart from work that became no fix", async () => {
    await thread();
    await keep("settled-1", HEAD, "conflict:job-1:settled-1");
    const { out } = await hail("10");
    assert.match(
      out,
      /A CONFLICT WITH THE BASE BRANCH[^\n]*\n {2}made on[^\n]*export settled-1\n/u,
    );
    assert.doesNotMatch(out, /WORK HAIL KEPT/u);
  });

  it("says that a settled conflict could not be kept, and why, and nothing for any other ending", async () => {
    await thread();
    await effect(TERMINAL_NOTICE_EFFECT, "shadowed", HEAD, { reason: "update-shadowed" });
    assert.doesNotMatch((await hail("10")).out, /could not be kept/u);
    await effect(TERMINAL_NOTICE_EFFECT, "again", HEAD, {
      ...{ reason: "update-shadowed", kept: "too-large" },
    });
    assert.match((await hail("10")).out, /conflict could not be kept, because it is too large\./u);
    const { heads } = JSON.parse((await hail("10", "--json")).out) as {
      heads: { unkeptConflict: unknown }[];
    };
    assert.deepEqual(
      heads.map(({ unkeptConflict }) => unkeptConflict),
      [[{ why: "too-large", at: AT.toISOString() }]],
    );
  });

  it("shows kept work of the current commit also when nothing else is known about it", async () => {
    await thread();
    await keep("work-1", HEAD);
    assert.match((await hail("10")).out, /hail patch export work-1/u);
  });

  it("tells a stop in Hail's words, and what a person can do", async () => {
    await thread();
    const notice = {
      ...{ posted: false as const, kind: "limit-reached", reason: "limit-pr-max-files" },
      ...{ what: "Hail stopped at a limit.", why: "It changes 200 files; the limit is 100." },
      actions: ["Split the pull request."],
    };
    const because = [{ condition: "stop", reason: "limit-pr-max-files" }];
    await decide({ commitSha: HEAD, outcome: "would-not-merge", because, onlyIf: [], notice });
    const { out } = await hail("10");
    for (const text of [
      "Hail would not merge this: [would-not-merge]\n- Hail stopped before it could merge. [limit-pr-max-files]",
      ...["  | Hail stopped at a limit.", "What a person can do:\n  | - Split the pull request."],
      "This is about the pushed commit c07dc07dc07d.",
    ]) {
      assert.ok(out.includes(text), `${text}\n---\n${out}`);
    }
  });

  it("says which commit was searched for known security problems", async () => {
    await thread();
    const scanned = (commit: string, outcome: string) =>
      decide({ vulnerabilities: { commit, outcome } });
    await scanned(HEAD, "clean");
    assert.match(
      (await hail("10")).out,
      /problems found nothing that counts\. It looked at the pushed commit c07dc07dc07d\. The fix changes no file/u,
    );
    await scanned(FIX, "blocked");
    assert.match(
      (await hail("10")).out,
      /problems found something that counts\. It looked at the fix 66ab66ab66ab\./u,
    );
    const { heads } = JSON.parse((await hail("10", "--json")).out) as {
      heads: { decision: Record<string, unknown> }[];
    };
    assert.deepEqual(heads[0]?.decision["vulnerabilities"], { commit: FIX, outcome: "blocked" });
  });

  it("says why there is nothing to show, and what to do", async () => {
    const missing = await hail("10");
    assert.equal(missing.code, EXIT_FAILURE);
    assert.match(missing.err, /never worked on "10".*opt-in label/u);
    await thread("octo-org/widgets", false);
    assert.match((await hail("10")).err, /not worked on "10" in shadow mode.*`mode: shadow`/u);
    await scratch.db.query("TRUNCATE thread");

    await thread();
    assert.match((await hail("10")).out, /no decision yet[\s\S]*nothing is due[\s\S]*bot:retry/u);
    const job = (state: string, reason: string | null) =>
      scratch.db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, state, available_at, outcome, finished_at)
         VALUES ('run.internal-review', $1, $1, $2, $3, $4::jsonb, $5)`,
        [
          ...[KEY, state, AT, reason && JSON.stringify({ kind: "ignored", reason })],
          reason === null ? null : AT,
        ],
      );
    await job("done", "no-consent");
    assert.match((await hail("10")).out, /not opted in.*opt-in label again/u);
    const blockers = (detail: string) =>
      scratch.db.query("UPDATE job SET outcome = jsonb_set(outcome, '{blockers}', $1::jsonb)", [
        JSON.stringify([{ id: "consent", detail }]),
      ]);
    await blockers("not-opted-in");
    assert.match((await hail("10")).out, /not opted in.*opt-in label again/u);
    await blockers("foreign-commit");
    const foreign = await hail("10");
    assert.match(foreign.out, /by a listed bot/u);
    assert.match(foreign.out, /Take that commit out, let the bot open a new pull request/u);
    assert.doesNotMatch(foreign.out, /opt-in label again/u);
    const shown = JSON.parse((await hail("10", "--json")).out) as { due: unknown };
    assert.deepEqual(shown.due, {
      kind: "ended",
      reason: "no-consent",
      detail: "foreign-commit",
    });
    await scratch.db.query("UPDATE job SET outcome = jsonb_build_object('reason', 'pr-closed')");
    assert.match((await hail("10")).out, /closed or merged before Hail had decided/u);
    await job("queued", null);
    assert.match(
      (await hail("10")).out,
      /still at work on it; next is the review, due 2031-03-04/u,
    );

    await scratch.db.query(
      "UPDATE job SET state = 'claimed', claimed_at = now(), heartbeat_at = now() WHERE state = 'queued'",
    );
    assert.match((await hail("10")).out, /at work on it now: the review, since/u);
    await scratch.db.query(
      "UPDATE job SET heartbeat_at = now() - interval '3 minutes' WHERE state = 'claimed'",
    );
    assert.match((await hail("10")).out, /took up the review at .* no sign of life since/u);
    await scratch.db.query("DELETE FROM job");
    await scratch.db.query(
      "INSERT INTO thread_wait (thread_key, head, reason, expires_at) VALUES ($1, $2, 'external-pending', now() - interval '1 hour')",
      [KEY, HEAD],
    );
    assert.match(
      (await hail("10")).out,
      /waited for something \[external-pending\]\. That wait is over since[\s\S]*bot:retry/u,
    );
    await scratch.db.query("UPDATE thread SET closed_at = $1", [AT]);
    assert.match((await hail("10")).out, /closed or merged before Hail had decided \[closed\]/u);

    await thread("octo-org/gadgets");
    const several = await hail("10");
    assert.equal(several.code, EXIT_FAILURE);
    assert.match(several.err, /octo-org\/gadgets#10, octo-org\/widgets#10/u);
  });

  it("shows an earlier commit when asked, or when there is nothing else", async () => {
    await whole();
    await scratch.db.query("UPDATE thread SET head_sha = $1", ["9".repeat(40)]);
    const { out } = await hail("10");
    assert.match(
      out,
      /no decision yet about the current commit 999999999999\.[\s\S]*earlier commit/u,
    );
    assert.match(out, /commit c07dc07dc07d\nHail would merge this once/u);
    const newer =
      /newer commit, 999999999999\. This fix is for the earlier commit c07dc07dc07d and may not fit/u;
    assert.match(out, newer);
    const written = await hail("10", "--fix", path.join(dir, "older.patch"));
    assert.equal(written.code, EXIT_OK);
    assert.match(written.out, newer);
    assert.ok(written.out.startsWith("  WARNING: The pull request has a newer commit"));
    assert.doesNotMatch(written.out, /the current one of the pull request/u);
    await review("9".repeat(40), "internal", "New");
    const now = await hail("10");
    assert.match(now.out, /So far:[\s\S]*1 other commit not shown; use --all/u);
    assert.ok(!now.out.includes("c07dc07dc07d"));
    assert.ok((await hail("10", "--all")).out.includes("commit c07dc07dc07d"));
  });

  it("takes only the name of a pull request", async () => {
    assert.deepEqual(pullRequestOf("octo-org/tools/widgets#7"), {
      ...{ repo: "octo-org/tools/widgets", number: 7 },
    });
    assert.deepEqual(pullRequestOf("#7"), { repo: null, number: 7 });
    for (const text of ["", "0", "widgets#7", "octo-org/widgets", "a b/c#1", "7x"]) {
      assert.equal(pullRequestOf(text), null, text);
    }
    assert.equal((await hail("widgets")).code, EXIT_USAGE);
    assert.equal((await hail("7", "--fix=")).code, EXIT_USAGE);
  });
});
