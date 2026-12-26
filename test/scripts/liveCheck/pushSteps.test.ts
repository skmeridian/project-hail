import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { compare, runSteps } from "../../../scripts/live-check/compare.js";
import { fakeRun } from "../../../scripts/live-check/fakeRun.js";
import { createGitGate } from "../../../scripts/live-check/gitGate.js";
import { appIdentity, createGitSide } from "../../../scripts/live-check/gitSide.js";
import type { GitSide } from "../../../scripts/live-check/gitSide.js";
import { PUSH_STEPS } from "../../../scripts/live-check/pushSteps.js";
import type { Bench, RunContext } from "../../../scripts/live-check/steps.js";
import type { Exec } from "../../../src/workspace/exec.js";
import { GitRunner } from "../../../src/workspace/git.js";
import { SteppingClock } from "../../forge/stubFetch.js";
import { makeOrigin, makeTempRoot } from "../../workspace/support/harness.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";

const URL_ = "https://github.com/octo-org/widgets-testbed.git";
const NO_WORKFLOW =
  " ! [remote rejected] x -> x (refusing to allow a GitHub App to create or update workflow `.github/workflows/live-check.yml` without `workflows` permission)\n";

describe("live check: the pushes, with real git behind the git gate", () => {
  let root: TempRoot;
  let origin: Origin;
  let made = 0;
  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
  });
  after(() => root.dispose());

  /**
   * The real git side. Below the gate, which sees the address of the code host,
   * a repository on disk takes its place; it refuses a workflow file as the code host does.
   */
  async function setup(env: Readonly<Record<string, string>> = {}) {
    const folder = path.join(root.dir, `run-${String((made += 1))}`);
    await mkdir(folder);
    const run = `t${String(made)}`;
    const pushed: string[] = [];
    const local: Exec = {
      run: async (spec) => {
        const args = spec.args.map((arg) =>
          arg === URL_ ? origin.url : arg.replace("file.allow=never", "file.allow=always"),
        );
        if (args.includes("push")) {
          const [commit = ""] = (args.at(-1) ?? "").split(":");
          const tree = ["ls-tree", "-r", "--name-only", commit];
          const gitDir = spec.env["GIT_DIR"] ?? "";
          const files = await root.git.text(tree, { cwd: folder, gitDir });
          if (files.includes(".github/workflows/")) {
            const stderr = Buffer.from(NO_WORKFLOW);
            const ended = { timedOut: false, aborted: false, truncated: false };
            return { exitCode: 1, stdout: Buffer.alloc(0), stderr, ...ended };
          }
          pushed.push(args.at(-1) ?? "");
        }
        return root.exec.run({ ...spec, args });
      },
    };
    const fake = fakeRun();
    const { repo } = fake;
    const tip = async (branch: string): Promise<string | null> => {
      const line = await root.git.text(["ls-remote", origin.url, `refs/heads/${branch}`], {
        cwd: folder,
      });
      return line.split("\t")[0] ?? null;
    };
    const reads = { defaultBranch: () => Promise.resolve("main") };
    const host = Object.create(fake.host, {
      repo: {
        value: { ...fake.host.repo, ...reads, branchHead: (_: unknown, b: string) => tip(b) },
      },
    }) as RunContext["host"];
    const scope = { slug: repo.slug, run, defaultBranch: "main", folder, writing: () => true };
    const gate = createGitGate(local, scope);
    const git: GitSide = await createGitSide({
      ...{ folder, repo, host: fake.host, clock: new SteppingClock() },
      git: new GitRunner({ exec: gate, hostEnv: { ...process.env, ...env } }),
      identity: appIdentity(9001, "hail-bot[bot]"),
    });
    const bench: Bench = {
      ...fake.bench,
      makeBranch: (name) => origin.branch(name, "main"),
      authorOf: async (commit) => {
        const show = ["log", "-1", "--format=%ae", commit];
        const email = await root.git.text(show, { cwd: root.dir, gitDir: origin.url });
        return /^(\d+)\+hail-bot\[bot\]@users\.noreply\.github\.com$/u.exec(email)?.[1] ?? null;
      },
    };
    const context: RunContext = { ...fake, host, bench, run, git };
    return { context, gate, pushed };
  }

  it("end as expected, and nothing is sent to the default branch", async () => {
    const { context, gate, pushed } = await setup();
    const answers = await runSteps(PUSH_STEPS, context);
    assert.deepEqual(
      answers.map(({ result, after: seen }) => `${result}: ${seen}`),
      [
        "ok: pushed, found at the new commit, by Hail's account",
        "ok: remote-refused (workflow-files), known as a workflow refusal, branch as before",
        "ok: refused (default-branch), known as the default branch, refused for that alone, branch as before",
      ],
    );
    assert.deepEqual(gate.refused, [], "Hail refused the default branch itself");
    assert.equal(pushed.length, 1);
    const rows = compare(PUSH_STEPS, answers, await runSteps(PUSH_STEPS, fakeRun()));
    assert.ok(rows.every(({ verdict }) => verdict === "as expected"));
  });

  it("are counted as refused behind a proxy, and nothing runs", async () => {
    const { context, gate, pushed } = await setup({ HTTPS_PROXY: "http://proxy.invalid" });
    const answers = await runSteps(PUSH_STEPS, context);
    assert.deepEqual(new Set(answers.map(({ result }) => result === "ok")), new Set([false]));
    assert.match(gate.refused[0] ?? "", /HTTPS_PROXY/iu);
    assert.doesNotMatch(gate.refused.join(), /proxy\.invalid/u);
    assert.deepEqual(pushed, []);
  });

  it("show a refusal nobody expected as what it is", async () => {
    const { context } = await setup();
    const push: GitSide["push"] = () =>
      Promise.resolve({ kind: "remote-refused", because: "branch-rules" });
    const answers = await runSteps(PUSH_STEPS, { ...context, git: { push } });
    const rows = compare(PUSH_STEPS, answers, []);
    assert.deepEqual(new Set(rows.map(({ verdict }) => verdict)), new Set(["UNEXPECTED"]));
    assert.match(rows[1]?.real ?? "", /remote-refused \(branch-rules\), NOT known/u);
  });
});
