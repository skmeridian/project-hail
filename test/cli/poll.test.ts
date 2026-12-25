import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { polledRepos } from "../../src/cli/compose/scheduled.js";
import { EXIT_FAILURE, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "../config/fixtures.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { testContext } from "./support.js";

const MINIMAL = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");

async function poll(argv: readonly string[]) {
  const { context, err } = testContext({
    env: { HAIL_APP_ID: "1001", HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value" },
    files: new FakeConfigFiles({ "hail.yaml": MINIMAL }),
  });
  return { code: await runCli(["poll", "--config", "hail.yaml", ...argv], context), err: err() };
}

describe("hail poll", () => {
  it("needs --once: there is no loop", async () => {
    const result = await poll([]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /poll needs --once/u);
  });

  it("refuses when no served repository is polled, naming the setting", async () => {
    const result = await poll(["--once"]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /^hail: poll cannot start: .*forges\.\*\.polling\.enabled/u);
  });
});

describe("polledRepos", () => {
  const forge = (enabled: boolean) => ({
    kind: "github",
    auth: { type: "token", token: "${secret:bot}" },
    bot_id: "4000",
    webhook: { enabled: false },
    polling: { enabled },
  });

  it("lists served repositories on forges with polling, whatever their mode", () => {
    const config = parseConfig(
      minimal({
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
        forges: { main: forge(true) },
        repos: {
          "octo-org/widgets": { mode: "shadow" },
          "octo-org/gadgets": { mode: "live" },
          "octo-org/gizmos": { mode: "off" },
        },
      }),
    );
    assert.deepEqual(
      polledRepos(config)
        .map((repo) => repo.slug)
        .sort(),
      ["octo-org/gadgets", "octo-org/widgets"],
    );
  });
});
