import assert from "node:assert/strict";
import { it } from "node:test";

import { versionProbe } from "../../../src/cli/compose/versionProbe.js";
import { FakeProcessHost } from "../../fakes/processHost.js";

const ENV = {
  PATH: "/tools:relative",
  EXAMPLE_KEY: "an invented key",
  HTTPS_PROXY: "http://proxy.example",
  HOME: "/home/example",
};

it("asks a CLI for its version and hands it no key, home, proxy or relative directory", async () => {
  const host = new FakeProcessHost();
  const asked = versionProbe(host, "/host", ENV, "linux")("example", ["--version"]);
  const [child] = host.spawned;
  child?.printOut("", "example 1.2.3", "more");
  child?.end();
  assert.deepEqual(await asked, { ok: true, version: "example 1.2.3" });
  assert.deepEqual(child?.spec.env, { PATH: "/tools" });
  assert.deepEqual([child.spec.cwd, child.spec.args], ["/host", ["--version"]]);
});

it("gives no version when the CLI does not start, fails or prints nothing", async () => {
  const host = new FakeProcessHost();
  const probe = versionProbe(host, "/host", ENV, "linux");
  host.failNextLaunch = "not found";
  assert.deepEqual(await probe("example", []), { ok: false });
  host.onSpawn = (child) => {
    child.end();
  };
  assert.deepEqual(await probe("example", []), { ok: false });
  const failed = new FakeProcessHost();
  const asked = versionProbe(failed, "/host", ENV, "linux")("example", []);
  failed.spawned[0]?.printOut("example 1.2.3");
  failed.spawned[0]?.end({ exitCode: 1 });
  assert.deepEqual(await asked, { ok: false });
});
