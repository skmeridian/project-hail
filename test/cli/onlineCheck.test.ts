import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requiredCheckFindings } from "../../src/cli/compose/onlineCheck.js";
import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { HostError } from "../../src/forge/types.js";
import type { ForgeRegistry } from "../../src/forge/types.js";
import { minimal } from "../config/fixtures.js";
import type { Raw } from "../config/fixtures.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { memoryFetch, testContext } from "./support.js";

const SLUG = "octo-org/widgets";
const REPO = { forgeId: "main", slug: SLUG };

const registry = (host: FakeCodeHost): ForgeRegistry => ({
  ...{ defaultForgeId: "main", ids: () => ["main"] },
  get: () => host,
});
const find = (host: FakeCodeHost, repo: Raw = {}) =>
  requiredCheckFindings(parseConfig(minimal({ repos: { [SLUG]: repo } })), registry(host));

describe("what the code host requires, asked for hail config check --online", () => {
  it("notes how many checks were read, and repeats none of their names", async () => {
    const host = new FakeCodeHost({ forgeId: "main" });
    host.addRepo(SLUG);
    host.setRequiredChecks(REPO, "main", { checks: [{ name: "\u001b[31mbuild" }], unread: null });
    const { warnings, notes } = await find(host);
    assert.deepEqual(warnings, []);
    assert.equal(notes.length, 1);
    assert.match(
      notes[0]?.message ?? "",
      /^checks the code host requires on the default branch: 1$/u,
    );
  });

  it("warns once per repository about rules it could not read, and what that means", async () => {
    for (const [mayBypass, says] of [
      [null, /not known whether the bot account may bypass these rules, so the gate refuses/u],
      [false, /cannot bypass the rules, so the gate goes on/u],
      [true, /the gate refuses every merge/u],
    ] as const) {
      const host = new FakeCodeHost({ forgeId: "main" });
      host.addRepo(SLUG);
      const parts = [{ rules: "rulesets", permission: "Metadata: read" }];
      const unread = { parts, mayBypass };
      host.setRequiredChecks(REPO, "main", { checks: [], unread });
      const { warnings, notes } = await find(host);
      assert.deepEqual(notes, []);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]?.message ?? "", /^could not read rulesets of the default branch/u);
      assert.match(warnings[0]?.message ?? "", says);
      assert.match(
        warnings[0]?.message ?? "",
        /Give the bot account Metadata: read to remove this$/u,
      );
    }
  });

  it("warns when the question fails, and notes a forge that cannot answer it", async () => {
    const failing = new FakeCodeHost({ forgeId: "main" });
    failing.addRepo(SLUG);
    failing.fail("checks.requiredFor", new HostError("transient", "text of the host"));
    const { warnings } = await find(failing);
    assert.deepEqual(
      warnings.map((issue) => issue.message),
      ["could not ask the code host (transient)"],
    );
    const unable = new FakeCodeHost({ forgeId: "main", capabilities: { requiredChecks: false } });
    unable.addRepo(SLUG);
    assert.match((await find(unable)).notes[0]?.message ?? "", /name them in checks\.required/u);
  });

  it("asks nothing about a repository that is off or opted out", async () => {
    const host = new FakeCodeHost({ forgeId: "main" });
    const none = { warnings: [], notes: [] };
    assert.deepEqual(await find(host, { mode: "off" }), none);
    assert.deepEqual(await find(host, { checks: { use_branch_protection: false } }), none);
  });
});

describe("hail config check --online", () => {
  const API = "https://api.github.com/repos/octo-org/widgets";
  const text = JSON.stringify(
    minimal({
      secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
      repos: { [SLUG]: { fix: { enabled: false } } },
      forges: {
        main: {
          ...{ kind: "github", auth: { type: "token", token: "${secret:bot}" }, bot_id: "4000" },
          ...{ webhook: { enabled: false }, polling: { enabled: true } },
        },
      },
    }),
  );
  async function check(argv: readonly string[], env: Record<string, string>, routes: Raw = {}) {
    const net = memoryFetch(routes);
    const { context, out, err } = testContext({
      ...{ env, fetch: net.fetch },
      files: new FakeConfigFiles({ "hail.yaml": text }),
    });
    const code = await runCli(["config", "check", "hail.yaml", ...argv], context);
    return { code, out: out(), err: err(), seen: net.seen };
  }
  const env = { HAIL_BOT_CREDENTIAL: "invented-bot-value" };

  it("reads GitHub with the configured credential, prints the answer and writes nothing", async () => {
    const result = await check(["--online", "--strict"], env, {
      [`GET ${API}`]: { id: 11, full_name: SLUG, default_branch: "main" },
      [`GET ${API}/branches/main`]: { protected: false },
      [`GET ${API}/rules/branches/main?per_page=100`]: [],
    });
    assert.equal(result.code, EXIT_OK, result.err + result.out);
    assert.match(result.out, /checks the code host requires on the default branch: 0\n/u);
    assert.ok(result.seen.every((request) => request.method === "GET"));
    assert.equal((result.out + result.err).includes(env.HAIL_BOT_CREDENTIAL), false);
  });

  it("fails --strict when the rules could not be read", async () => {
    const routes = { [`GET ${API}`]: { id: 11, full_name: SLUG, default_branch: "main" } };
    const result = await check(["--online", "--strict"], env, routes);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.out, /could not read classic branch protection and rulesets/u);
  });

  it("uses no network and no secret without the flag, and says how a credential is missing with it", async () => {
    const offline = await check([], {});
    assert.equal(offline.code, EXIT_OK);
    assert.deepEqual(offline.seen, []);
    const missing = await check(["--online"], {});
    assert.equal(missing.code, EXIT_FAILURE);
    assert.match(missing.err, /config check --online/u);
  });
});
