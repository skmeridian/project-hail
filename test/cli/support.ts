import assert from "node:assert/strict";

import type { CliContext } from "../../src/cli/commands.js";
import type { HostRuntime } from "../../src/cli/compose/runtime.js";
import type { FetchFn, FetchResponse } from "../../src/forge/transport.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";

/** One request the in-memory network saw. */
export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string | undefined;
}

/**
 * An in-memory `fetch`: answers from `routes` (keyed `METHOD url`), records
 * every request, and fails the test on a request nothing was prepared for.
 */
export function memoryFetch(routes: Readonly<Record<string, unknown>> = {}): {
  fetch: FetchFn;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetch: FetchFn = (url, init) => {
    seen.push({ method: init.method, url, body: init.body });
    const key = `${init.method} ${url}`;
    if (!Object.hasOwn(routes, key)) {
      return Promise.resolve(response(404, { message: "Not Found" }));
    }
    return Promise.resolve(response(200, routes[key]));
  };
  return { fetch, seen };
}

function response(status: number, json: unknown): FetchResponse {
  return {
    status,
    headers: {
      forEach: (callback) => {
        callback("application/json", "content-type");
      },
    },
    text: () => Promise.resolve(JSON.stringify(json)),
  };
}

/** A command context built from fakes; a test overrides what it is about. Captures both output streams. */
export function testContext(overrides: Partial<CliContext> = {}): {
  context: CliContext;
  out: () => string;
  err: () => string;
} {
  let out = "";
  let err = "";
  const context: CliContext = {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    env: {},
    files: new FakeConfigFiles(),
    createFile: () => assert.fail("no file is written in this test"),
    readFrom: () => assert.fail("no file is read in this test"),
    connectDb: () => assert.fail("no database in this test"),
    readMigrations: () => Promise.resolve([]),
    fetch: () => assert.fail("no network in this test"),
    probeClone: () => assert.fail("no git in this test"),
    clock: new FakeClock(),
    startedAt: new FakeClock().now(),
    hostname: "host-a",
    pid: 1,
    platform: process.platform,
    arch: "x64",
    node: "22.14.0",
    onStop: () => () => undefined,
    version: "0.0.0",
    ...overrides,
  };
  return { context, out: () => out, err: () => err };
}

/** A host runtime built from fakes, with the log lines it received. */
export function testRuntime(overrides: Partial<HostRuntime> = {}): {
  runtime: HostRuntime;
  lines: string[];
} {
  const lines: string[] = [];
  const runtime: HostRuntime = {
    env: {},
    files: new FakeConfigFiles(),
    fetch: () => assert.fail("no network in this test"),
    clock: new FakeClock(),
    connectDb: () => assert.fail("no database in this test"),
    readMigrations: () => Promise.resolve([]),
    hostname: "host-a",
    pid: 1,
    platform: process.platform,
    logLine: (line) => {
      lines.push(line);
    },
    onStop: () => () => undefined,
    ...overrides,
  };
  return { runtime, lines };
}
