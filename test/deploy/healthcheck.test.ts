import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";

import { HEALTHCHECK_URL_ENV, httpProbe, runHealthcheck } from "../../src/deploy/healthcheck.js";
import type { HealthProbe } from "../../src/deploy/healthcheck.js";

function fakeProbe(answer: number | Error): HealthProbe & { urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    get: (url) => {
      urls.push(url.href);
      return typeof answer === "number" ? Promise.resolve(answer) : Promise.reject(answer);
    },
  };
}

async function withServer<T>(server: Server, body: (origin: string) => Promise<T>): Promise<T> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await body(`http://127.0.0.1:${String(port)}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("runHealthcheck", () => {
  it("is healthy and probes nothing when no URL is configured", async () => {
    for (const env of [{}, { [HEALTHCHECK_URL_ENV]: "" }, { [HEALTHCHECK_URL_ENV]: "  " }]) {
      const probe = fakeProbe(500);
      const result = await runHealthcheck(env, probe);
      assert.equal(result.healthy, true);
      assert.match(result.detail, /nothing probed/);
      assert.deepEqual(probe.urls, []);
    }
  });

  it("is healthy only for a 2xx answer", async () => {
    const env = { [HEALTHCHECK_URL_ENV]: "http://127.0.0.1:8080/health" };
    for (const [status, healthy] of [
      [200, true],
      [204, true],
      [199, false],
      [301, false],
      [404, false],
      [503, false],
    ] as const) {
      const probe = fakeProbe(status);
      assert.equal((await runHealthcheck(env, probe)).healthy, healthy, String(status));
      assert.deepEqual(probe.urls, ["http://127.0.0.1:8080/health"]);
    }
  });

  it("fails closed on a probe error, a bad URL and a non-http scheme, without echoing the value", async () => {
    const secretUrl = "http://user:invented-password@127.0.0.1:1/health";
    const refused = await runHealthcheck(
      { [HEALTHCHECK_URL_ENV]: secretUrl },
      fakeProbe(new Error(`connect ECONNREFUSED ${secretUrl}`)),
    );
    assert.equal(refused.healthy, false);
    assert.ok(!refused.detail.includes("invented-password"));

    for (const value of [
      "::invented-password::",
      "https://invented-password.example.org/health",
      "file:///etc/hosts",
    ]) {
      const probe = fakeProbe(200);
      const result = await runHealthcheck({ [HEALTHCHECK_URL_ENV]: value }, probe);
      assert.equal(result.healthy, false, value);
      assert.ok(!result.detail.includes("invented-password"), value);
      assert.deepEqual(probe.urls, []);
    }
  });
});

describe("httpProbe", () => {
  it("resolves with the status code of a real local server", async () => {
    const server = createServer((req, res) => {
      res.statusCode = req.url === "/health" ? 200 : 503;
      res.end("ok");
    });
    await withServer(server, async (origin) => {
      assert.equal(await httpProbe.get(new URL(`${origin}/health`), 2000), 200);
      assert.equal(await httpProbe.get(new URL(`${origin}/other`), 2000), 503);
    });
  });

  it("rejects at the timeout when the server never answers", async () => {
    const server = createServer(() => {
      // Never respond.
    });
    await withServer(server, async (origin) => {
      await assert.rejects(httpProbe.get(new URL(`${origin}/health`), 100), /timed out/);
    });
  });

  it("rejects at the total deadline when the server keeps trickling bytes", async () => {
    const timers = new Set<NodeJS.Timeout>();
    const server = createServer((_req, res) => {
      res.writeHead(200);
      // Activity well inside the deadline, for ever: an inactivity timeout never fires.
      const drip = setInterval(() => res.write("."), 20);
      timers.add(drip);
      res.once("close", () => {
        clearInterval(drip);
        timers.delete(drip);
      });
    });
    try {
      await withServer(server, async (origin) => {
        const started = Date.now();
        await assert.rejects(httpProbe.get(new URL(`${origin}/health`), 200), /timed out/);
        assert.ok(Date.now() - started < 2000, "settled near the deadline");
      });
    } finally {
      for (const timer of timers) clearInterval(timer);
    }
  });

  it("rejects when nothing is listening", async () => {
    const server = createServer();
    const origin = await withServer(server, (o) => Promise.resolve(o));
    await assert.rejects(httpProbe.get(new URL(`${origin}/health`), 2000));
  });
});
