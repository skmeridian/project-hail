import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeLocalSite, onceOnly, sharedRead } from "../../../src/cli/compose/localSite.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import type { HostRuntime } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { comingBack, githubFetch, signIn } from "../../web/support/signIn.js";
import { testRuntime } from "../support.js";

const ENV = {
  HAIL_READ_DATABASE_URL: "reader-url",
  HAIL_WEBSITE_SESSION_SECRET: "invented session text for local tests only",
  HAIL_WEBSITE_GITHUB_CLIENT_ID: "invented-client",
  HAIL_WEBSITE_GITHUB_CLIENT_SECRET: "invented-client-text",
};
const config = parseConfig(
  minimal({
    website: {
      local: { origin: "http://localhost:8081", readers: [{ accounts: ["1001"], repos: "all" }] },
    },
  }),
);

function site(overrides: Partial<HostRuntime> = {}) {
  const events: string[] = [];
  const { runtime } = testRuntime({ env: ENV, fetch: githubFetch(1001), ...overrides });
  return { events, handle: composeLocalSite(config, {}, runtime, (event) => events.push(event)) };
}

describe("the status site on this computer", () => {
  it("names the settings that are missing, and no value", () => {
    const some = { ...ENV, HAIL_READ_DATABASE_URL: " ", HAIL_WEBSITE_GITHUB_CLIENT_ID: "" };
    assert.throws(() => site({ env: some }), {
      constructor: ComposeError,
      message: "these settings are missing: HAIL_READ_DATABASE_URL, HAIL_WEBSITE_GITHUB_CLIENT_ID",
    });
    assert.throws(() => site({ env: { ...ENV, HAIL_WEBSITE_SESSION_SECRET: "short" } }), {
      constructor: ComposeError,
      message: "HAIL_WEBSITE_SESSION_SECRET needs at least 32 characters",
    });
  });

  it("needs the key only while changes are switched on", () => {
    const changesConfig = parseConfig(
      minimal({
        website: {
          local: {
            origin: "http://localhost:8081",
            readers: [{ accounts: ["1001"], repos: "all" }],
          },
          changes: { enabled: true, accounts: ["1001"], public_keys: [] },
        },
      }),
    );
    const { runtime } = testRuntime({ env: { ...ENV, HAIL_WEBSITE_CHANGES: "on" } });
    assert.throws(() => composeLocalSite(changesConfig, {}, runtime, () => undefined), {
      constructor: ComposeError,
      message:
        "HAIL_WEBSITE_CHANGE_KEY has to be the private line of the key while HAIL_WEBSITE_CHANGES is on",
    });
    const { runtime: switchedOff } = testRuntime({ env: ENV });
    assert.doesNotThrow(() => composeLocalSite(changesConfig, {}, switchedOff, () => undefined));
  });

  it("asks the database only for somebody who is signed in", async () => {
    // A runtime without a database fails the test when it is asked for one.
    const { handle } = site();
    const answer = await handle({ method: "GET", path: "/", headers: {} });
    assert.match(String(answer.body), /Sign in with GitHub/u);
  });

  it("says that the status could not be read, and nothing else", async () => {
    const connectDb = () => {
      throw new Error("private detail");
    };
    const { handle, events } = site({ connectDb });
    const cookie = await signIn(handle);
    const answer = await handle({ method: "GET", path: "/", headers: { cookie } });
    assert.equal(answer.status, 503);
    assert.doesNotMatch(String(answer.body), /private/u);
    assert.deepEqual(events, ["site.signin.done", "site.read.failed"]);
  });

  it("takes no report, and ends each sign-in once", async () => {
    const { handle } = site();
    const put = await handle({ method: "PUT", path: "/snapshot", headers: {} });
    assert.equal(put.status, 404);
    const back = await comingBack(handle);
    assert.equal((await handle(back)).status, 302);
    assert.equal((await handle(back)).status, 400);
  });
});

describe("what the site keeps in memory", () => {
  it("shares one read for ten seconds, and never a failure", async () => {
    let time = 0;
    let reads = 0;
    let broken = false;
    const { read, forget } = sharedRead(
      () => {
        reads += 1;
        return broken ? Promise.reject(new Error("down")) : Promise.resolve(reads);
      },
      () => new Date(time),
    );
    assert.deepEqual(await Promise.all([read(), read()]), [1, 1]);
    time = 9_999;
    assert.equal(await read(), 1);
    time = 10_000;
    assert.equal(await read(), 2);
    time = 20_000;
    broken = true;
    await assert.rejects(read());
    broken = false;
    assert.equal(await read(), 4);
    forget();
    assert.equal(await read(), 5);
  });

  it("forgets a sign-in when it is over, and refuses more than it can remember", async () => {
    let time = 0;
    const once = onceOnly(() => new Date(time));
    const first = async (id: string, until: number) => (await once(id, until)).first;
    assert.equal(await first("a", 5), true);
    time = 1;
    assert.deepEqual(await once("a", 5), { first: false, usedAt: 0 });
    for (let count = 1; count < 10_000; count += 1) await once(String(count), 5);
    assert.equal(await first("b", 10), false);
    time = 5;
    assert.equal(await first("b", 10), true);
  });
});
