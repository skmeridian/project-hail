import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { formatMachine, machineFindings } from "../../../src/cli/compose/machineCheck.js";
import type { MachineFindings } from "../../../src/cli/compose/machineCheck.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";

/** A machine with the two directories and the named programs, seen as a POSIX one. */
interface Machine {
  readonly env?: Readonly<Record<string, string>>;
  readonly programs?: readonly string[];
  readonly missingDirs?: boolean;
  readonly mode?: "live" | "shadow";
}

const ACCOUNT = "invented-value-of-a-variable";
const READY = { PATH: "relative:/tools", CLAUDE_CONFIG_DIR: ACCOUNT, EXAMPLE_KEY: ACCOUNT };
const claude = (more: Raw = {}): Raw => ({
  ...{ type: "cli", adapter: "claude-code", auth: { mode: "subscription" }, ...more },
});

function look(agents: Raw, machine: Machine = {}, more: Raw = {}): Promise<MachineFindings> {
  const { mode = "shadow" } = machine;
  const config = parseConfig(
    minimal({
      ...{ agents, repos: { "octo-org/widgets": { mode } } },
      workspace: { root: "/w", host_root: "/h", accept_detection_only: true },
      ...more,
    }),
  );
  const { env = READY, programs = ["/tools/claude"], missingDirs = false } = machine;
  const found = missingDirs ? null : { uid: 1, gid: 1, mode: 0o700 };
  return machineFindings(config, {
    env,
    files: { readText: () => Promise.reject(new Error("no such file")) },
    platform: "linux",
    configDir: path.resolve("config"),
    realPath: (file) => (file === "/linked" ? "/w/bin" : file),
    commandFs: { isFile: (file) => programs.includes(file), readText: () => null },
    rootProbe: {
      platform: "linux",
      stat: () => Promise.resolve(found),
      canWrite: () => Promise.resolve(true),
    },
  });
}
const texts = (issues: MachineFindings["problems"]): string =>
  issues.map(({ path: at, message }) => `${at}: ${message}`).join("\n");

describe("what hail config check --here says about this machine", () => {
  it("finds no problem where the directories, the program and the sign-in are there", async () => {
    const found = await look({ helper: claude() });
    assert.deepEqual(found.problems, []);
    assert.doesNotMatch(texts(found.warnings), /signed in/u);
    assert.match(formatMachine(found), /this machine: nothing found that keeps Hail from working/u);
  });

  it("says for a live repository which agent can read outside its checkout", async () => {
    const { problems } = await look({ helper: claude() }, { mode: "live" });
    assert.match(texts(problems), /roles\.fix: the agent helper can read files outside/u);
    assert.doesNotMatch(texts(problems), /roles\.review/u);
  });

  it("says when a directory is missing, as a worker does at its start", async () => {
    const { problems } = await look({ helper: claude() }, { missingDirs: true });
    assert.match(texts(problems), /workspace\.root: the directory does not exist/u);
    assert.match(texts(problems), /workspace\.host_root: the directory does not exist/u);
  });

  it("warns about an entry of PATH in a workspace directory, also behind a link", async () => {
    for (const [PATH, setting] of [
      ["/tools:/w/jobs/bin", /workspace\.root: an entry of PATH/u],
      ["/tools:/h", /workspace\.host_root: an entry of PATH/u],
      ["/tools:/linked", /workspace\.root: an entry of PATH/u],
    ] as const) {
      const { problems, warnings } = await look({ helper: claude() }, { env: { ...READY, PATH } });
      assert.deepEqual(problems, []);
      assert.match(texts(warnings), setting);
      assert.doesNotMatch(texts(warnings), /jobs|linked/u);
    }
    assert.doesNotMatch(texts((await look({ helper: claude() })).warnings), /entry of PATH/u);
  });

  it("says when the program of an agent is not there", async () => {
    const { problems } = await look({ helper: claude() }, { programs: ["relative/claude"] });
    assert.equal(problems.length, 1);
    assert.match(texts(problems), /agents\.helper: its program "claude" was not found here/u);
  });

  it("takes a full path as the program", async () => {
    const agents = { helper: claude({ command: "/opt/agent" }) };
    assert.deepEqual((await look(agents, { programs: ["/opt/agent"] })).problems, []);
  });

  it("warns by its name about a program for lockfiles that is not there", async () => {
    const rule = (path: string, program: string): Raw => ({ path, regenerate: [program, "lock"] });
    const lockfiles = [rule("a.lock", "claude"), rule("b.lock", "widget-tool")];
    const repos = { "octo-org/widgets": { mode: "shadow", sync: { lockfiles } } };
    const { problems, warnings } = await look({ helper: claude() }, {}, { repos });
    assert.deepEqual(problems, []);
    const said = warnings.filter(({ path: at }) => at.endsWith("sync.lockfiles"));
    assert.equal(said.length, 1);
    assert.match(texts(said), /the program "widget-tool" was not found here, .*to a person/u);
  });

  it("asks nothing about an agent that no role names", async () => {
    const spare = claude({ command: "nowhere" });
    assert.deepEqual((await look({ helper: claude(), spare })).problems, []);
  });

  it("asks about an agent that only an external reviewer in use names", async () => {
    const base = minimal();
    const agents = { helper: claude(), spare: claude({ command: "nowhere" }) };
    const missing = async (external: string): Promise<string> => {
      const defaults = {
        ...(base["defaults"] as Raw),
        ...{ external_review: { reviewers: ["second"] }, review: { external } },
      };
      const reviewers = { second: { type: "agent", agents: ["spare"] } };
      return texts((await look(agents, {}, { reviewers, defaults })).problems);
    };
    assert.match(await missing("required"), /agents\.spare: its program "nowhere"/u);
    assert.equal(await missing("off"), "");
  });

  it("warns when no variable says where the sign-in is, and prints no value", async () => {
    const { warnings } = await look({ helper: claude() }, { env: { PATH: "/tools" } });
    const said = texts(warnings);
    assert.match(said, /CLAUDE_CODE_OAUTH_TOKEN or CLAUDE_CONFIG_DIR is not set here/u);
    assert.equal(said.includes(ACCOUNT), false);
  });

  it("says when the variable of an API key is empty", async () => {
    const agents = {
      helper: claude({ auth: { mode: "api-key", api_key_env: ["EXAMPLE_KEY"] } }),
    };
    assert.deepEqual((await look(agents)).problems, []);
    const { problems, warnings } = await look(agents, { env: { ...READY, EXAMPLE_KEY: "" } });
    assert.match(texts(problems), /agents\.helper\.auth\.api_key_env: EXAMPLE_KEY is not set/u);
    assert.doesNotMatch(texts(warnings), /signed in/u);
  });

  it("says when an adapter file cannot be read", async () => {
    const { problems } = await look({ helper: claude({ adapter: "missing.yaml" }) });
    assert.match(texts(problems), /agents\.helper: adapter is not a bundled one/u);
  });
});
