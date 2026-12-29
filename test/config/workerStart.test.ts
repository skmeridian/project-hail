import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const ROOTS = {
  root: "/srv/hail/work",
  host_root: "/srv/hail/host",
  accept_detection_only: true,
};

/** A configuration `hail worker` accepts, with top-level sections and the one repository changed. */
const check = (over: object = {}, repo: object = {}) =>
  checkConfig({
    ...minimal(),
    routing: { instance_id: "hail-a" },
    workspace: ROOTS,
    repos: { "octo-org/widgets": { mode: "shadow", ...repo } },
    ...over,
  });
const paths = (issues: readonly { readonly path: string }[]) => issues.map(({ path }) => path);
const REQUIRED = 'repos["octo-org/widgets"].checks.required';

describe("what hail config check says about the start of a worker", () => {
  it("says nothing about a configuration a worker starts with", () => {
    assert.deepEqual(check().startProblems, []);
    assert.ok(!formatConfigCheck(check()).includes("does not start"));
  });

  it("names each missing setting, all of them at once", () => {
    const bare = check({ routing: {}, workspace: {} }, { mode: "live" });
    assert.equal(bare.ok, true, "it loads all the same");
    assert.deepEqual(paths(bare.startProblems), [
      "routing.instance_id",
      "workspace.root",
      "workspace.host_root",
      "workspace.accept_detection_only",
    ]);
    assert.match(formatConfigCheck(bare), /hail worker does not start with it \(4\):/u);
  });

  it("accepts run_as in place of the detection-only guarantee, and refuses a user that is not an account name", () => {
    const workspace = {
      ...ROOTS,
      accept_detection_only: false,
      run_as: { user: "hail-agent", via: "sudo" },
    };
    assert.deepEqual(check({ workspace }).startProblems, []);
    assert.equal(
      check({ workspace: { ...workspace, run_as: { user: "-root", via: "sudo" } } }).ok,
      false,
    );
  });

  it("asks for a sandbox or for the accepted weaker guarantee where an agent writes", () => {
    const workspace = { ...ROOTS, accept_detection_only: false };
    const setting = "workspace.accept_detection_only";
    assert.deepEqual(paths(check({ workspace }).startProblems), [setting]);
    const fix = { agents: ["helper"], min_enforcement: "sandboxed" };
    assert.deepEqual(check({ workspace }, { roles: { fix } }).startProblems, []);
  });

  it("refuses a rules file of the repository where the code host cannot give it", () => {
    const instructions = { file: "AGENTS.md" };
    assert.deepEqual(check({}, { instructions }).startProblems, []);
    const { main } = minimal()["forges"] as { main: object };
    const auth = { type: "token", token: "${env:HAIL_FORGE_TOKEN}" };
    const forges = { main: { ...main, kind: "gitea", base_url: "https://git.example.com", auth } };
    const setting = 'repos["octo-org/widgets"].instructions.file';
    assert.ok(paths(check({ forges }, { instructions }).startProblems).includes(setting));
    assert.ok(!paths(check({ forges }).startProblems).includes(setting));
  });

  it("lets a GitHub repository be live, and no other", () => {
    assert.deepEqual(check({}, { mode: "live" }).startProblems, []);
    const { main } = minimal()["forges"] as { main: object };
    const auth = { type: "token", token: "${env:HAIL_FORGE_TOKEN}" };
    const forges = { main: { ...main, kind: "gitea", base_url: "https://git.example.com", auth } };
    const setting = 'repos["octo-org/widgets"].mode';
    const [refused] = check({ forges }, { mode: "live" }).startProblems.filter(
      ({ path }) => path === setting,
    );
    assert.match(refused?.message ?? "", /the writes of gitea were never tried. Set mode: shadow/u);
    assert.ok(!paths(check({ forges }).startProblems).includes(setting));
  });

  it("counts a repository without a mode as one in shadow mode", () => {
    const off = { "octo-org/gears": { mode: "off" }, "octo-org/widgets": { mode: "shadow" } };
    assert.deepEqual(check({ repos: off }).startProblems, []);
    const unset = check({ repos: { "octo-org/widgets": {} } });
    assert.deepEqual(unset.startProblems, []);
    const none = check({ repos: { "octo-org/widgets": { mode: "off" } } });
    assert.match(none.startProblems[0]?.message ?? "", /serves no repository/u);
  });
});

describe("a repository without a required check", () => {
  it("is a note where the code host may require one, and a warning where nothing can", () => {
    const usual = check();
    assert.ok(paths(usual.notes).includes(REQUIRED));
    assert.ok(!paths(usual.warnings).includes(REQUIRED));
    const alone = check({}, { checks: { use_branch_protection: false } });
    assert.ok(paths(alone.warnings).includes(REQUIRED));
    assert.ok(!paths(alone.notes).includes(REQUIRED));
  });

  it("is nothing to mention with a check, with allow_no_checks, or when the repository is off", () => {
    const named = { required: [{ name: "test", source: "app:4242" }] };
    for (const repo of [
      { checks: named },
      { checks: { allow_no_checks: true, use_branch_protection: false } },
      { mode: "off" },
    ]) {
      const { warnings, notes } = check({}, repo);
      assert.ok(!paths([...warnings, ...notes]).includes(REQUIRED), JSON.stringify(repo));
    }
  });
});
