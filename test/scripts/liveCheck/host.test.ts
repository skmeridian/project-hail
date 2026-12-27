import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

import { buildHost } from "../../../scripts/live-check/host.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { SteppingClock } from "../../forge/stubFetch.js";

const SLUG = "octo-org/widgets-testbed";
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

/** The live check's host over an invented GitHub, and the permissions of each token it asked for. */
async function build() {
  const clock = new SteppingClock(new Date("2026-01-01T00:00:00.000Z"));
  const asked: Record<string, string>[] = [];
  const fetch: FetchFn = (url, init) => {
    const { pathname } = new URL(url);
    let body: unknown = { id: 1, body: "Hello.", created_at: "2026-01-01T00:00:00Z" };
    if (pathname.endsWith("/installation")) body = { id: 7 };
    if (pathname.endsWith("/comments")) {
      const at = "2026-01-01T00:00:00Z";
      const user = { id: 9001, login: "hail-bot[bot]", type: "Bot" };
      body = { id: 1, body: "Hello.", created_at: at, updated_at: at, user };
    }
    if (pathname.endsWith("/access_tokens")) {
      const { permissions } = JSON.parse(String(init.body)) as {
        permissions: Record<string, string>;
      };
      asked.push(permissions);
      body = { token: "invented-token", expires_at: "2099-01-01T00:00:00Z" };
    }
    const forEach = (callback: (value: string, name: string) => void): void => {
      callback("application/json", "content-type");
    };
    const text = () => Promise.resolve(JSON.stringify(body));
    return Promise.resolve({ status: 200, headers: { forEach }, text });
  };
  const gate = {
    ...{ refused: [], fetch, writing: () => true },
    openWrites: () => undefined,
    pin: () => undefined,
  };
  const request = { slug: SLUG, mode: "write", appId: 1001, keyFile: "key.pem" } as const;
  return { ...(await buildHost(request, KEY, gate, clock)), asked };
}

describe("live check: its tokens", () => {
  it("may report a check in the set-up, which the tokens of the adapter may not", async () => {
    const { api, asked, host, repo } = await build();
    const path = `/repos/${SLUG}/statuses/${"a".repeat(40)}`;
    await api.json({ method: "POST", path, repo, body: { state: "success" } });
    assert.equal(asked.at(-1)?.["statuses"], "write");
    await host.comments.post({ kind: "pr", repo, number: 7 }, "Hello.");
    assert.equal(asked.length, 2, "the adapter asks for a token of its own");
    assert.notEqual(asked.at(-1)?.["statuses"], "write");
  });
});
