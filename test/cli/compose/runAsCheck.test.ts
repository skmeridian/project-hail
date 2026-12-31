import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseConfig } from "../../../src/config/parse.js";
import { assertRunAs as check } from "../../../src/cli/compose/startChecks.js";
import type { RunAsProbe } from "../../../src/runners/process/runAs.js";
import { minimal } from "../../config/fixtures.js";

const workspace = {
  root: "/srv/hail/work",
  host_root: "/srv/hail/host",
  run_as: { user: "hail-agent", via: "sudo" },
};

function config(mode: "live" | "shadow" = "live") {
  return parseConfig(
    minimal({
      workspace,
      repos: { "octo-org/widgets": { mode } },
      forges: {
        main: {
          kind: "github",
          auth: { type: "app", app_id: 1001, private_key: "file:/etc/hail/github-app.pem" },
          bot_id: "4000",
          webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
        },
      },
      secrets: { webhook_file: { source: "file:/etc/hail/webhook-secret" } },
    }),
  );
}

/** The folders of the configuration are invented, so no link is followed unless a test says so. */
const assertRunAs: typeof check = (settings, options) =>
  check(settings, { realPath: (file) => Promise.resolve(file), ...options });

const caps = new Set(["agent", "workspace"] as const);

describe("assertRunAs", () => {
  // The setting itself is refused elsewhere: accounts, sudo and /etc/passwd are Linux.
  const linuxOnly = { skip: process.platform !== "linux" };
  it("warns in live mode when run_as is absent and does not refuse", async () => {
    const warnings: string[] = [];
    const bare = parseConfig(minimal({ repos: { "octo-org/widgets": { mode: "live" } } }));
    await assertRunAs(bare, {
      capabilities: caps,
      warn: (text) => warnings.push(text),
      platform: "linux",
      pid: 4242,
      env: {},
      kernelRelease: () => Promise.resolve("6.8.0-generic"),
    });
    assert.match(warnings.join("\n"), /workspace.run_as/u);
  });

  it("starts on Windows and macOS without the setting, and never looks for a Linux kernel there", async () => {
    const bare = parseConfig(minimal({ repos: { "octo-org/widgets": { mode: "live" } } }));
    const unreadable = () => Promise.reject(new Error("no such file"));
    const start = (platform: NodeJS.Platform) =>
      assertRunAs(bare, {
        capabilities: caps,
        warn: () => undefined,
        platform,
        pid: 4242,
        env: {},
        kernelRelease: unreadable,
      });
    await start("win32");
    await start("darwin");
    await assert.rejects(start("linux"), /not WSL/u);
  });

  it("refuses the setting on anything but Linux", async () => {
    await assert.rejects(
      assertRunAs(config(), {
        capabilities: caps,
        warn: () => undefined,
        platform: "darwin",
        pid: 4242,
        env: {},
        launcherExists: () => Promise.resolve(true),
      }),
      /Windows and macOS/u,
    );
  });

  it("looks at the real folder behind a link, and above both", linuxOnly, async () => {
    let seen: RunAsProbe | undefined;
    const start = (realPath: (file: string) => Promise<string>) =>
      assertRunAs(config(), {
        ...{ capabilities: caps, warn: () => undefined, platform: "linux", pid: 4242, env: {} },
        ...{ hailUser: "hail", userName: "hail", nodePath: "/usr/bin/node" },
        launcherPath: "/opt/hail/dist/runners/process/runAsLauncher.js",
        launcherExists: () => Promise.resolve(true),
        fileExists: () => Promise.resolve(false),
        realPath,
        probe: (_user, frame) => {
          seen = frame;
          const report = {
            readable: [],
            db: "skipped",
            workRoot: "ready",
            protectedHardlinks: true,
          };
          return Promise.resolve({ code: 0, stdout: JSON.stringify(report) });
        },
      });
    await start((file) => Promise.resolve(file.replace("/srv/hail", "/data/disk")));
    assert.equal(seen?.writeDir, "/data/disk/work");
    for (const dir of ["/srv/hail", "/srv", "/data/disk", "/data"])
      assert.ok(seen.installPaths?.includes(dir), dir);
    await assert.rejects(
      start(() => Promise.reject(new Error("no such folder"))),
      /could not be looked up/u,
    );
  });

  it("proves the key and the database without sending the password", linuxOnly, async () => {
    let seen: RunAsProbe | undefined;
    await assertRunAs(config(), {
      capabilities: caps,
      warn: () => undefined,
      platform: "linux",
      pid: 4242,
      env: { HAIL_DATABASE_URL: `postgres://hail:${"x".repeat(6)}@db.example:5432/hail` },
      configOrigin: { kind: "file", path: "/etc/hail/hail.config.yaml", chosenBy: "option" },
      hailUser: "hail",
      userName: "hail",
      nodePath: "/usr/bin/node",
      launcherPath: "/opt/hail/dist/runners/process/runAsLauncher.js",
      launcherExists: () => Promise.resolve(true),
      fileExists: () => Promise.resolve(false),
      probe: (_user, frame) => {
        seen = frame;
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            readable: [],
            db: "challenged",
            workRoot: "ready",
            protectedHardlinks: true,
          }),
        });
      },
    });
    assert.ok(seen !== undefined);
    assert.ok(seen?.paths.includes("/etc/hail/github-app.pem"));
    assert.ok(seen?.paths.includes("/etc/hail/webhook-secret"));
    assert.ok(seen?.paths.includes("/etc/hail/hail.config.yaml"));
    assert.ok(seen?.paths.includes("/proc/self/environ") === false);
    assert.ok(seen?.paths.some((item) => /^\/proc\/\d+\/environ$/u.test(item)));
    assert.equal(seen?.db?.database, "hail");
    assert.equal(seen?.db?.user, "hail");
    assert.equal(JSON.stringify(seen).includes("hail:secret@"), false);
    assert.equal(seen?.writeDir, "/srv/hail/work");
  });

  it(
    "probes the service environment file and host home while excluding the agent home",
    linuxOnly,
    async () => {
      let seen: RunAsProbe | undefined;
      await assertRunAs(config(), {
        capabilities: caps,
        warn: () => undefined,
        platform: "linux",
        pid: 4242,
        env: {
          HAIL_ENV_FILE: "/etc/hail/service.env",
          HAIL_BACKUP_COPY_SIGNIN: "/srv/keys/copy.pem",
          HAIL_BACKUP_DIR: "/srv/dumps",
        },
        userName: "hail",
        hailUser: "hail",
        launcherExists: () => Promise.resolve(true),
        fileExists: () => Promise.resolve(true),
        passwdText:
          "hail:x:1000:1000::/home/hail:/bin/sh\nhail-agent:x:1001:1001::/home/hail-agent:/bin/sh\nother-ai:x:1002:1002::/home/other-ai:/bin/sh\n",
        probe: (_user, frame) => {
          seen = frame;
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              readable: [],
              db: "skipped",
              workRoot: "ready",
              protectedHardlinks: true,
            }),
          });
        },
      });
      assert.ok(seen?.paths.includes("/etc/hail/service.env"));
      assert.ok(seen?.paths.includes("/srv/keys/copy.pem"));
      assert.ok(seen?.paths.includes("/srv/dumps"));
      assert.ok(seen?.paths.includes("/home/hail"));
      assert.ok(seen?.paths.includes("/home/hail-agent/.claude") === false);
      assert.ok(seen?.paths.includes("/home/other-ai/.claude"));
    },
  );

  it(
    "refuses live mode when the agent can read the key, and names the change",
    linuxOnly,
    async () => {
      await assert.rejects(
        assertRunAs(config(), {
          capabilities: caps,
          warn: () => undefined,
          platform: "linux",
          pid: 4242,
          env: {},
          launcherExists: () => Promise.resolve(true),
          fileExists: () => Promise.resolve(false),
          hailUser: "hail",
          userName: "hail",
          nodePath: "/usr/bin/node",
          launcherPath: "/opt/hail/dist/runners/process/runAsLauncher.js",
          probe: () =>
            Promise.resolve({
              code: 0,
              stdout: JSON.stringify({
                readable: ["/etc/hail/github-app.pem"],
                db: "skipped",
                workRoot: "ready",
                protectedHardlinks: true,
              }),
            }),
        }),
        /mode 0600/u,
      );
    },
  );

  it("refuses shadow mode when the launcher does not exist", async () => {
    const warnings: string[] = [];
    await assert.rejects(
      assertRunAs(config("shadow"), {
        capabilities: caps,
        warn: (text) => warnings.push(text),
        platform: "linux",
        pid: 4242,
        env: {},
        launcherExists: () => Promise.resolve(false),
        hailUser: "hail",
        nodePath: "/usr/bin/node",
        launcherPath: "/opt/hail/dist/runners/process/runAsLauncher.js",
      }),
      /launcher is not there.*sudoers rule/su,
    );
    assert.deepEqual(warnings, []);
  });

  it(
    "reports unowned agent-user processes without turning them into a kill action",
    linuxOnly,
    async () => {
      const warnings: string[] = [];
      await assertRunAs(config("shadow"), {
        capabilities: caps,
        warn: (text) => warnings.push(text),
        platform: "linux",
        pid: 4242,
        env: {},
        userName: "hail",
        launcherExists: () => Promise.resolve(true),
        fileExists: () => Promise.resolve(false),
        probe: () =>
          Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              readable: [],
              db: "skipped",
              workRoot: "ready",
              protectedHardlinks: true,
              unownedProcesses: 2,
            }),
          }),
      });
      assert.match(warnings.join(""), /2 process\(es\).*will not kill/u);
    },
  );
});
