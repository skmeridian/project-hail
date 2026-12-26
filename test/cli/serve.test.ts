import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { composeWebhookSources } from "../../src/cli/compose/serve.js";
import { EXIT_FAILURE, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { signGitHubBody } from "../../src/forge/github/signature.js";
import { minimal } from "../config/fixtures.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { testContext } from "./support.js";

const YAML = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
const ENV = {
  HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
  HAIL_DATABASE_URL: "postgres://db.invalid/hail?application_name=invented-marker-value",
};

async function serve(argv: readonly string[], yaml = YAML, env: Record<string, string> = ENV) {
  const files = new FakeConfigFiles({ "hail.yaml": yaml });
  const { context, out, err } = testContext({ env, files });
  const code = await runCli(["serve", "--config", "hail.yaml", ...argv], context);
  for (const value of Object.values(ENV)) assert.ok(!(out() + err()).includes(value));
  return { code, err: err() };
}

describe("hail serve: refusals before anything is opened", () => {
  it("names the setting whose secret cannot be read", async () => {
    const { code, err } = await serve([], YAML, { HAIL_DATABASE_URL: ENV.HAIL_DATABASE_URL });
    assert.equal(code, EXIT_FAILURE);
    assert.match(err, /serve cannot start: forges\.main\.webhook\.secret cannot be read/u);
  });

  it("needs the database, a forge with webhooks and a port", async () => {
    const noDb = await serve([], YAML, { HAIL_WEBHOOK_SECRET: ENV.HAIL_WEBHOOK_SECRET });
    assert.match(noDb.err, /HAIL_DATABASE_URL is not set/u);
    const polled = YAML.replace(
      /webhook:\n\s+secret: .*/u,
      "webhook: { enabled: false }\n    polling: { enabled: true }",
    );
    assert.notEqual(polled, YAML);
    assert.match(
      (await serve([], polled)).err,
      /webhooks enabled \(forges\.\*\.webhook\.enabled\)/u,
    );
    for (const port of ["65536", "-1", "http", ""]) {
      assert.notEqual((await serve(["--port", port])).code, 0, port);
    }
  });
});

describe("webhook sources from the configuration", () => {
  const body = new TextEncoder().encode("{}");
  const configured = (webhook: Record<string, unknown>) => {
    const raw = minimal();
    const forges = raw["forges"] as { main: Record<string, unknown> };
    return parseConfig({ ...raw, forges: { main: { ...forges.main, webhook } } });
  };
  const read = (setting: string | number): Promise<string> =>
    Promise.resolve(`value-of-${setting}`);
  const accepts = async (webhook: Record<string, unknown>, secret: string): Promise<boolean> => {
    const sources = await composeWebhookSources(configured(webhook), { read });
    const headers = { "x-hub-signature-256": signGitHubBody(body, `value-of-${secret}`) };
    return sources.get("main")?.verify(body, headers) ?? false;
  };
  const now = "${env:NOW}";
  const before = "${env:BEFORE}";

  it("accepts the previous secret as well, and only while it is configured", async () => {
    const both = { secret: now, previous_secret: before };
    assert.equal(await accepts(both, now), true);
    assert.equal(await accepts(both, before), true);
    assert.equal(await accepts({ secret: now }, before), false);
    assert.equal(await accepts(both, "another"), false);
  });

  it("refuses an empty secret, naming the setting, even when the other one is good", async () => {
    const config = configured({ secret: now, previous_secret: before });
    for (const [empty, setting] of [
      [now, "secret"],
      [before, "previous_secret"],
    ] as const) {
      for (const nothing of ["", " \n"]) {
        await assert.rejects(
          composeWebhookSources(config, {
            read: (asked) => (asked === empty ? Promise.resolve(nothing) : read(asked)),
          }),
          { name: "ComposeError", message: `forges.main.webhook.${setting} is empty` },
        );
      }
    }
  });

  it("reads the webhook secrets and no credential of the code host", async () => {
    const asked: (string | number)[] = [];
    await composeWebhookSources(configured({ secret: now, previous_secret: before }), {
      read: (setting) => {
        asked.push(setting);
        return read(setting);
      },
    });
    assert.deepEqual(asked, [now, before]);
  });
});
