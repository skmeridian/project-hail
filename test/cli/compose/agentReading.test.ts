import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  agentReadingFindings,
  assertAgentReading,
  createReadingLook,
  readableSignIns,
} from "../../../src/cli/compose/agentReading.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { ForgeRegistry, RepoMeta } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import { createRunnerRegistry } from "../../../src/runners/registry.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";

/** The three agents. Every CLI answers with this version, or not at all. */
const registryWith = (version: string | null) => {
  const probe = () => Promise.resolve(version === null ? { ok: false } : { ok: true, version });
  return createRunnerRegistry([
    { id: "claude", adapter: "claude-code", probe },
    { id: "codex", adapter: "codex", probe },
    { id: "gemini", adapter: "gemini", probe },
  ]);
};
const cli = (adapter: string): Raw => ({ type: "cli", adapter, auth: { mode: "subscription" } });

/** The one repository, with one agent for each of the two roles. */
function configOf(
  entry: Raw,
  review = "claude",
  fix = "codex",
  more: Raw = {},
  reviewers: Raw = {},
  plan?: Raw,
) {
  const roles = {
    review: { agents: [review], ...more },
    fix: { agents: [fix] },
    ...(plan === undefined ? {} : { plan }),
  };
  return parseConfig(
    minimal({
      agents: { claude: cli("claude-code"), codex: cli("codex"), gemini: cli("gemini") },
      defaults: { trust: { maintainers: [{ id: "1001", login: "alice" }] }, roles },
      reviewers,
      repos: { "octo-org/widgets": { mode: "live", ...entry } },
    }),
  );
}

const forgesWith = (isPublic?: RepoMeta["isPublic"]): ForgeRegistry =>
  ({
    defaultForgeId: "main",
    get: () => ({ repo: isPublic === undefined ? {} : { isPublic } }),
  }) as unknown as ForgeRegistry;
const PRIVATE = forgesWith(() => Promise.resolve(false));
const BOTH = { accept_agents_read_worker_files: ["fix", "resolve"] };

const TRIED = "2.1.358 (Claude Code)";
interface Look {
  readonly forges?: ForgeRegistry;
  readonly places?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly version?: string | null;
}

const look = (
  config: ReturnType<typeof configOf>,
  { forges = PRIVATE, places = [], platform = "linux", version = TRIED }: Look = {},
) =>
  agentReadingFindings({
    ...{ config, registry: registryWith(version), platform, forges },
    signIns: () => Promise.resolve(places),
  });
const text = (issues: readonly { path: string; message: string }[]): string =>
  issues.map((one) => `${one.path}: ${one.message}`).join("\n");

describe("agents that read outside their checkout, in a live repository", () => {
  it("refuses each role whose agent is not known to stay inside, and names both", async () => {
    const { problems } = await look(configOf({}));
    assert.equal(problems.length, 2);
    assert.match(text(problems), /roles\.fix: the agent codex can read files outside/u);
    assert.match(text(problems), /roles\.resolve: the agent codex/u);
    assert.match(text(problems), /adding fix to .*accept_agents_read_worker_files/u);
    assert.doesNotMatch(text(problems), /claude/u, "its read-only profile was seen to refuse");
  });

  it("counts the agents of fix for conflicts only while fixes are on", async () => {
    const { problems } = await look(configOf({ fix: { enabled: false } }));
    assert.doesNotMatch(text(problems), /roles\.resolve/u);
  });

  it("takes an agent that nobody has tried like one that reads, a stand-in included", async () => {
    const { problems } = await look(configOf(BOTH, "claude", "codex", { failover: ["gemini"] }));
    assert.match(
      text(problems),
      /roles\.review: whether the agent gemini can read .* is unknown: not tried/u,
    );
  });

  it("looks at the agents of the external reviewers too, stand-ins included", async () => {
    const reviewers = {
      ...{ one: { type: "agent", agents: ["claude"], failover: ["gemini"] } },
      two: { type: "agent", agents: ["codex"] },
    };
    const withThem = (external: string, accepted: string[] = []) =>
      look(
        configOf(
          {
            accept_agents_read_worker_files: ["fix", "resolve", ...accepted],
            ...{ external_review: { reviewers: ["one", "two"] }, review: { external } },
          },
          ...(["claude", "codex", {}, reviewers] as const),
        ),
      );
    const { problems } = await withThem("required");
    assert.equal(problems.length, 2);
    assert.match(text(problems), /the agent gemini .*adding external to/u);
    assert.match(text(problems), /the agent codex .*adding external to/u);
    assert.deepEqual((await withThem("required", ["external"])).problems, []);
    assert.deepEqual((await withThem("off")).problems, [], "nobody runs them");
  });

  it("counts a refusal only where it was tried: the platform, and from which version on", async () => {
    const said = async (more: Look): Promise<string> => {
      const { problems } = await look(configOf(BOTH), more);
      return text(problems);
    };
    for (const version of [TRIED, "2.1.359", "2.2.0", "3.0"]) {
      assert.equal(await said({ version }), "");
    }
    assert.match(
      await said({ version: "2.1.99" }),
      /claude .*not tried on this version \(2\.1\.99/u,
    );
    assert.match(
      await said({ version: null }),
      /not tried on this version \(it could not be read/u,
    );
    assert.match(await said({ platform: "darwin" }), /not tried on this platform \(darwin\)/u);
  });

  it("accepts per role, and says at every start what that means", async () => {
    const { problems, warnings } = await look(configOf(BOTH));
    assert.deepEqual(problems, []);
    assert.equal(warnings.length, 2);
    assert.match(text(warnings), /everything the worker's user can read may end up/u);
    const other = await look(configOf({ accept_agents_read_worker_files: ["review"] }));
    assert.equal(other.problems.length, 2, "review says nothing about fix and resolve");
  });

  it("lets nothing accept it for a public repository, or one that cannot be asked about", async () => {
    for (const forges of [
      forgesWith(() => Promise.resolve(true)),
      forgesWith(() => Promise.reject(new Error("no answer"))),
      forgesWith(),
    ]) {
      const { problems } = await look(configOf(BOTH), { forges });
      assert.equal(problems.length, 2);
      assert.match(text(problems), /No setting accepts that/u);
    }
  });

  it("refuses while a sign-in of another program is readable, and only warns on Windows", async () => {
    const places = ["the GitHub command line"];
    const posix = await look(configOf(BOTH), { places });
    assert.match(
      text(posix.problems),
      /can read sign-ins of other programs \(the GitHub command line\)/u,
    );
    const all = { accept_agents_read_worker_files: ["review", "fix", "resolve"] };
    const windows = await look(configOf(all), { places, platform: "win32" });
    assert.deepEqual(windows.problems, []);
    assert.match(text(windows.warnings), /cannot be told on Windows/u);
  });

  it("does not look at a repository in shadow mode", async () => {
    const { problems, warnings } = await look(configOf({ mode: "shadow" }), { places: ["SSH"] });
    assert.deepEqual([...problems, ...warnings], []);
  });

  it("stops a start with every problem, and passes the warnings on when there is none", async () => {
    const warned: string[] = [];
    const start = (entry: Raw): Promise<void> =>
      assertAgentReading(
        {
          ...{
            config: configOf(entry),
            registry: registryWith(TRIED),
            platform: "linux",
            forges: PRIVATE,
          },
          signIns: () => Promise.resolve([]),
        },
        (issue) => warned.push(issue.path),
      );
    await assert.rejects(start({}), ComposeError);
    await start(BOTH);
    assert.equal(warned.length, 2);
  });
});

describe("the look before each run", () => {
  /** A guarded host in a mode, whose repository answers as told. */
  const ask = async (
    isPublic: () => Promise<boolean>,
    more: {
      readonly mode?: "live" | "shadow";
      readonly entry?: Raw;
      readonly runner?: string;
      readonly signIns?: readonly string[];
      readonly version?: string;
    } = {},
  ): Promise<string | null> => {
    const fake = new FakeCodeHost({ forgeId: "main" });
    fake.addRepo("octo-org/widgets");
    const host = guardWrites(
      { ...fake, repo: { ...fake.repo, isPublic } },
      () => more.mode ?? "live",
      { log: new MemoryLogger() },
    );
    const forges: ForgeRegistry = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    const look = createReadingLook({
      ...{ config: configOf(more.entry ?? BOTH), platform: "linux", forges },
      registry: registryWith(more.version ?? TRIED),
      signIns: () => Promise.resolve(more.signIns ?? []),
    });
    const runner = more.runner ?? "codex";
    const [role, profile] =
      runner === "claude"
        ? (["review", "read-only"] as const)
        : (["fix", "workspace-write"] as const);
    const job = look();
    const turn = () => job({ threadKey: "octo-org/widgets#7", role, profile, runner });
    const answer = await turn();
    assert.equal(await turn(), answer, "a repair turn gets the same answer");
    return answer;
  };
  const no = (): Promise<boolean> => Promise.resolve(false);
  const yes = (): Promise<boolean> => Promise.resolve(true);

  it("lets an accepted agent run while the repository is private, and not once it is public", async () => {
    assert.equal(await ask(no), null);
    assert.equal(await ask(yes), "public");
    assert.equal(await ask(yes, { mode: "shadow" }), null);
    assert.equal(await ask(yes, { runner: "claude" }), null, "it stays inside its checkout");
  });

  it("uses the immutable repository supplied for an issue key and refuses outside reading on a public repository", async () => {
    const fake = new FakeCodeHost({ forgeId: "main" });
    fake.addRepo("octo-org/widgets");
    const host = guardWrites(
      { ...fake, repo: { ...fake.repo, isPublic: () => Promise.resolve(true) } },
      () => "live",
      { log: new MemoryLogger() },
    );
    const forges: ForgeRegistry = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    const job = createReadingLook({
      config: configOf(BOTH),
      registry: registryWith(TRIED),
      platform: "linux",
      forges,
      signIns: () => Promise.resolve([]),
    })();
    assert.equal(
      await job({
        threadKey: "issue:repo-77#7",
        repository: { forgeId: "main", slug: "octo-org/widgets" },
        role: "plan",
        profile: "read-only",
        runner: "codex",
      }),
      "public",
    );
  });

  it("applies the read-only lock to the configured planner role", async () => {
    const planner = (enabled: boolean) =>
      configOf(
        { accept_agents_read_worker_files: ["fix", "resolve", "plan"], build: { enabled } },
        "claude",
        "claude",
        {},
        {},
        { agents: ["codex"] },
      );
    const config = planner(true);
    const off = await look(planner(false), {
      forges: forgesWith(() => Promise.resolve(true)),
    });
    assert.doesNotMatch(text(off.problems), /roles\.plan/u, "building is off, so it never runs");
    const publicResult = await look(config, { forges: forgesWith(() => Promise.resolve(true)) });
    assert.match(text(publicResult.problems), /roles\.plan:.*public/u);
    const unreadable = await look(config, { forges: forgesWith() });
    assert.match(text(unreadable.problems), /roles\.plan:.*public/u);
    const privateResult = await look(config, { forges: PRIVATE });
    assert.deepEqual(privateResult.problems, []);
  });

  it("asks the code host once for a job, and again for the next one", async () => {
    let asked = 0;
    const count = (): Promise<boolean> => {
      asked += 1;
      return no();
    };
    await ask(count);
    assert.equal(asked, 1);
    await ask(count);
    assert.equal(asked, 2);
  });

  it("notices another version of the CLI, a role nobody accepted and a readable sign-in", async () => {
    assert.equal(await ask(no, { runner: "claude", version: "2.0.0" }), "not-accepted");
    assert.equal(await ask(no, { entry: {} }), "not-accepted");
    assert.equal(await ask(no, { signIns: ["SSH"] }), "sign-ins");
  });

  it("reads who may read outside again before the next run", async () => {
    let entry: Raw = BOTH;
    const fake = new FakeCodeHost({ forgeId: "main" });
    fake.addRepo("octo-org/widgets");
    const host = guardWrites(
      { ...fake, repo: { ...fake.repo, isPublic: () => Promise.resolve(false) } },
      () => "live",
      { log: new MemoryLogger() },
    );
    const forges: ForgeRegistry = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    const look = createReadingLook({
      ...{ config: configOf(BOTH), platform: "linux", forges },
      configNow: () => configOf(entry),
      registry: registryWith(TRIED),
      signIns: () => Promise.resolve([]),
    });
    const turn = {
      threadKey: "octo-org/widgets#7",
      role: "fix" as const,
      profile: "workspace-write" as const,
      runner: "codex",
    };
    assert.equal(await look()(turn), null);
    entry = {};
    assert.equal(await look()(turn), "not-accepted");
  });

  it("asks after the guard moves the repository from shadow to live", async () => {
    let mode: "live" | "shadow" = "shadow";
    let asked = 0;
    const fake = new FakeCodeHost({ forgeId: "main" });
    fake.addRepo("octo-org/widgets");
    const host = guardWrites(
      {
        ...fake,
        repo: {
          ...fake.repo,
          isPublic: () => {
            asked += 1;
            return Promise.resolve(false);
          },
        },
      },
      () => mode,
      { log: new MemoryLogger() },
    );
    const forges: ForgeRegistry = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    const look = createReadingLook({
      ...{ config: configOf(BOTH), platform: "linux", forges },
      registry: registryWith(TRIED),
      signIns: () => Promise.resolve([]),
    });
    const turn = {
      threadKey: "octo-org/widgets#7",
      role: "fix" as const,
      profile: "workspace-write" as const,
      runner: "codex",
    };
    assert.equal(await look()(turn), null);
    assert.equal(asked, 0, "shadow mode is not asked");
    mode = "live";
    assert.equal(await look()(turn), null, "private, and the role is accepted");
    assert.equal(asked, 1);
  });

  it("takes a refused question for public, and brings the job back when there was no answer", async () => {
    const failing = (kind: "forbidden" | "transient") => () =>
      Promise.reject(new HostError(kind, "no answer"));
    assert.equal(await ask(failing("forbidden")), "public");
    await assert.rejects(ask(failing("transient")), (error) => isHostError(error, "transient"));
  });
});

describe("the look for sign-ins of other programs", () => {
  it("names the programs whose sign-in may be opened, and no path", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "hail-home-"));
    try {
      assert.deepEqual(await readableSignIns(home), []);
      await mkdir(path.join(home, ".config", "gh"), { recursive: true });
      await writeFile(path.join(home, ".config", "gh", "hosts.yml"), "an invented line\n");
      await writeFile(path.join(home, ".npmrc"), "an invented line\n");
      assert.deepEqual(await readableSignIns(home), ["the GitHub command line", "npm"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
