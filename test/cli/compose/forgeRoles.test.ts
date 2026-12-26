// Roles from GitHub's own answer, from the configuration to a command that runs or does not.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { optInByRole, toAuthzOptions } from "../../../src/cli/compose/access.js";
import { fixedConfig } from "../../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { HandlerDeps } from "../../../src/pipeline/handlers/deps.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { setup } from "../../forge/github/hostSetup.js";
import type { StubReply } from "../../forge/github/stubTransport.js";
import { createHarness } from "../../pipeline/handlers/harness.js";
import type { RunReport } from "../../pipeline/handlers/harness.js";

/** On no list of the configuration. */
const CAROL = { id: "3001", login: "carol" };
/** The only listed maintainer. */
const ALICE = { id: "1001", login: "alice" };

const answer = (permission: string, role: string, id = 3001): StubReply => ({
  json: { permission, role_name: role, user: { login: "carol", id, type: "User" } },
});

const kinds = (report: RunReport): string[] => report.queued.map((job) => job.kind);

/** Runs `bot:fix` by `actor`, with settings and lookup as `hail worker` composes them. */
async function command(reply: StubReply, forgePermission: object, actor = CAROL) {
  const github = setup();
  github.transport.on("GET", /\/collaborators\//u, reply);
  const composed: { deps?: HandlerDeps } = {};
  const harness = createHarness({
    host: { forgeId: "main", permissionLookup: github.host.permissionLookup },
    overrides: {
      permissions: (forgeId) => composed.deps?.permissions(forgeId),
      settingsFor: (repo) => composed.deps?.settingsFor(repo) ?? null,
    },
  });
  const { deps } = harness;
  const base = minimal();
  const config = parseConfig({
    ...base,
    defaults: {
      ...(base["defaults"] as object),
      authz: { forge_permission: forgePermission },
    },
  });
  composed.deps = composeHandlerDeps({
    config,
    modes: new JobModes(config, fixedConfig(config), new MemoryLogger()),
    forges: deps.forges,
    stores: deps,
    ownership: { owner: () => Promise.resolve(null) },
    identities: { leaseKeyOf: () => "https://forge.example#id:101" },
    instanceId: "hail-a",
    clock: deps.clock,
    log: { event: () => undefined, child: () => assert.fail("not used") },
    metrics: deps.metrics,
    loopGovernor: (state) => deps.loopGovernor(state),
    agentStep: deps.agentStep,
    mergeStep: deps.mergeStep,
  });
  const pr = harness.addOptedInPr();
  await harness.run(harness.jobFor("pr.labeled", pr.ref));
  await harness.store.supersedeQueued(harness.threadKey(pr.ref), "test");
  harness.clock.advance(60_000);
  const comment = harness.host.addComment({ kind: "pr", ...pr.ref }, actor, "bot:fix");
  const job = harness.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id);
  let report = await harness.run(job);
  let tries = 1;
  // A role that cannot be read is asked for again, a limited number of times.
  while (report.job.state === "queued") {
    assert.deepEqual(kinds(report), ["comment"]);
    harness.clock.advance(report.job.availableAt.getTime() - harness.clock.now().getTime());
    report = await harness.run(job);
    tries += 1;
  }
  return {
    queued: kinds(report),
    reason: report.job.outcome?.reason,
    tries,
    asked: github.transport.calls.length,
    lookup: composed.deps.permissions("main"),
  };
}

describe("roles from the code host, as composed", () => {
  const on = { enabled: true };

  it("lets a maintainer by GitHub's answer alone command Hail, and asks once", async () => {
    const run = await command(answer("write", "maintain"), on);
    assert.deepEqual(run.queued, ["run.fixer"]);
    assert.equal(run.asked, 1);
  });

  it("refuses whoever took over a maintainer's login: the id in the answer is another one", async () => {
    const run = await command(answer("admin", "admin", 3002), on);
    assert.deepEqual([run.queued, run.reason], [[], "denied"]);
    // Unread, not "no role": it was tried again, and asked once each time.
    assert.equal(run.tries, 6);
    assert.equal(run.asked, run.tries);
  });

  const REFUSED: Readonly<Record<string, StubReply>> = {
    "a stranger on a public repository": answer("read", "read"),
    "an account without access": answer("none", "none"),
    "write access, which makes a contributor": answer("write", "write"),
    "a custom role called maintain that may only read": answer("read", "maintain"),
    "a 404": { status: 404, json: { message: "Not Found" } },
  };
  for (const [name, reply] of Object.entries(REFUSED)) {
    it(`refuses ${name}`, async () => {
      const run = await command(reply, on);
      assert.deepEqual([run.queued, run.reason], [[], "denied"]);
    });
  }

  it("grants nothing and asks nothing while the setting is off, but has the lookup", async () => {
    const run = await command(answer("admin", "admin"), {});
    assert.deepEqual([run.queued, run.asked], [[], 0]);
    assert.notEqual(run.lookup, undefined);
  });

  it("does not ask about an account whose listed role is already as high", async () => {
    const run = await command(answer("none", "none"), on, ALICE);
    assert.deepEqual([run.queued, run.asked], [["run.fixer"], 0]);
  });
});

describe("who may opt a pull request in by a role on the code host", () => {
  const CAROL_ASKS = { forgeId: "main", slug: "octo-org/widgets" };
  /** Whether `actor` may, with GitHub's answer and the setting; `null` when nobody may by role. */
  async function may(level: string, setting: object, authz: object = {}, actor = CAROL) {
    const github = setup();
    const permission = level === "admin" ? "admin" : "write";
    const reply = answer(permission, level, Number(actor.id));
    github.transport.on("GET", /\/collaborators\//u, reply);
    const base = minimal();
    const config = parseConfig({
      ...base,
      defaults: {
        ...(base["defaults"] as object),
        authz: { forge_permission: setting, ...authz },
      },
    });
    const repo = configFor(config, CAROL_ASKS.slug);
    assert.ok(repo);
    const byRole = optInByRole(toAuthzOptions(config, repo).command, github.host.permissionLookup);
    return byRole === undefined ? null : await byRole(CAROL_ASKS, actor);
  }
  const on = { enabled: true };

  it("is `maintain` and `admin`, and only while the setting is on", async () => {
    assert.equal(await may("maintain", on), true);
    assert.equal(await may("admin", on), true);
    assert.equal(await may("admin", {}), null);
  });

  it("is never `write` or less, whatever role the mapping gives", async () => {
    const generous = { ...on, write: "maintainer", triage: "maintainer" };
    for (const level of ["write", "triage", "read"])
      assert.equal(await may(level, generous), false);
  });

  it("follows a mapping and a permission matrix that ask for more", async () => {
    assert.equal(await may("maintain", { ...on, maintain: "contributor" }), false);
    assert.equal(await may("admin", on, { permissions: { "opt-in": "operator" } }), false);
  });

  it("is no blocked account and no listed bot, whatever its role", async () => {
    assert.equal(await may("admin", on, { blocked: [CAROL.id] }), false);
    const own = { id: "4000", login: "somebody" };
    assert.equal(await may("admin", on, {}, own), false);
  });
});
