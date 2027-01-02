import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseAllDocuments } from "yaml";

import { parseArgs } from "../../src/cli/args.js";
import { findCommand } from "../../src/cli/commands.js";
import { ENV_DATABASE_URL } from "../../src/cli/compose/base.js";
import { COMMANDS } from "../../src/cli/run.js";

const DEPLOY = fileURLToPath(new URL("../../deploy", import.meta.url));

const read = (...parts: string[]): string => readFileSync(path.join(DEPLOY, ...parts), "utf8");

function serviceSettings(text: string): Map<string, string[]> {
  const settings = new Map<string, string[]>();
  let section = "";
  for (const line of text.split(/\r?\n/u)) {
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header !== null) {
      section = header[1] ?? "";
      continue;
    }
    if (section !== "Service") continue;
    const match = /^([^#=]+)=(.*)$/u.exec(line);
    if (match !== null) {
      const key = match[1] ?? "";
      settings.set(key, [...(settings.get(key) ?? []), match[2] ?? ""]);
    }
  }
  return settings;
}

/** Every list of words under `key`, at any depth. */
function wordLists(value: unknown, key: string): string[][] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([name, inner]: [string, unknown]) =>
    name === key && Array.isArray(inner) ? [inner.map(String)] : wordLists(inner, key),
  );
}

/** The arguments every container in a file hands to the image, whose entry point is `hail`. */
const fromYaml = (text: string, key: string): string[][] =>
  parseAllDocuments(text, { merge: true }).flatMap((document) => wordLists(document.toJS(), key));

/** The arguments of a unit; the template unit is started once for each capability. */
const fromUnit = (text: string): string[][] =>
  text.split(/\r?\n/u).flatMap((line) => {
    const [, words] = /^ExecStart=\/usr\/local\/bin\/hail (.+)$/u.exec(line) ?? [];
    if (words === undefined) return [];
    const instances = words.includes("%i") ? ["short", "agent"] : [""];
    return instances.map((name) => words.replace("%i", name).split(" "));
  });

/** Why the program would refuse these arguments, or null. The flags are those of the real commands. */
function refusal(argv: readonly string[]): string | null {
  const found = findCommand(COMMANDS, argv);
  if (found === null) return "no such command";
  const parsed = parseArgs(found.command, found.rest);
  if (!parsed.ok) return parsed.message;
  // Every flag is optional to the parser; the worker itself refuses to start without this one.
  const noMode = argv[0] === "worker" && parsed.args.flags["mode"] === undefined;
  return noMode ? "worker needs --mode" : null;
}

describe("the files under deploy/", () => {
  const files = (dir: string, ending: string): string[] =>
    readdirSync(path.join(DEPLOY, dir)).filter((name) => name.endsWith(ending));
  const shapes: readonly (readonly [string, readonly string[][], string])[] = [
    ["compose", fromYaml(read("compose", "docker-compose.yml"), "command"), ""],
    ...files("kubernetes", ".yaml").map(
      (name) => [name, fromYaml(read("kubernetes", name), "args"), ""] as const,
    ),
    ...files("systemd", ".service").map((name) => {
      const text = read("systemd", name);
      return [name, fromUnit(text), text] as const;
    }),
  ];

  for (const [name, commands, text] of shapes) {
    it(`${name} starts only commands the program accepts`, () => {
      if (commands.length === 0) {
        assert.match(text, /Linux only/u, "a unit with no hail command must say it is Linux only");
        return;
      }
      const refused = commands.map((argv) => [argv.join(" "), refusal(argv)] as const);
      assert.deepEqual(
        refused.filter(([, why]) => why !== null),
        [],
      );
    });
  }

  it("the backup and the watcher are Linux-only helpers around hail doctor --quick", () => {
    const watch = read("systemd", "watch.mjs");
    const backup = read("systemd", "backup.mjs");
    assert.match(watch, /doctor/u);
    assert.match(watch, /--quick/u);
    assert.equal(refusal(["doctor", "--quick"]), null);
    assert.match(backup, /HAIL_BACKUP_KEEP/u);
    assert.match(backup, /0o600/u);
    assert.match(backup, /rename/u);
    assert.match(read("systemd", "hail-backup.service"), /UMask=0077/u);
    assert.match(read("systemd", "hail-backup.service"), /Nice=10/u);
    assert.match(read("systemd", "hail-backup.service"), /IOSchedulingClass=idle/u);
    for (const name of [
      "hail-backup.service",
      "hail-backup.timer",
      "hail-watch.service",
      "hail-watch.timer",
      "hail-watch-test.service",
    ]) {
      assert.match(read("systemd", name), /Linux only/u, name);
    }
    assert.match(read("systemd", "hail-watch-test.service"), /--test/u);
  });

  it("turns the WSL starter for Windows programs off before the agent worker starts", () => {
    const unit = read("systemd", "hail-wsl-interop.service");
    assert.match(unit, /^ConditionVirtualization=wsl$/mu);
    assert.match(unit, /^Before=hail-worker@agent\.service$/mu);
    assert.match(unit, /for n in WSLInterop WSLInterop-late;.*echo 0 > "\$\$f" \|\| exit 1/u);
  });

  it("runs the encrypted copy only after a successful nightly dump and leaves it off by default", () => {
    const service = serviceSettings(read("systemd", "hail-backup.service"));
    assert.deepEqual(service.get("ExecStart"), [
      "/usr/bin/node /usr/local/lib/hail/backup.mjs",
      "/usr/bin/node /usr/local/lib/hail/backup-copy.mjs",
    ]);
    const env = read("systemd", "hail.env.example");
    for (const name of [
      "HAIL_BACKUP_COPY_URL",
      "HAIL_BACKUP_COPY_TENANT",
      "HAIL_BACKUP_COPY_CLIENT",
      "HAIL_BACKUP_COPY_SIGNIN",
      "HAIL_BACKUP_COPY_SEAL_TO",
    ])
      assert.match(env, new RegExp(`^${name}=$`, "mu"));
  });

  it("passes the build commit into the image without copying git metadata", () => {
    const dockerfile = readFileSync(path.join(DEPLOY, "..", "Dockerfile"), "utf8");
    assert.match(dockerfile, /ARG HAIL_BUILD_COMMIT/u);
    const buildStage =
      dockerfile.split("FROM deps AS build")[1]?.split("FROM ${NODE_IMAGE} AS runtime")[0] ?? "";
    const buildCommand = buildStage.match(/RUN corepack pnpm build/u)?.[0] ?? "";
    assert.notEqual(buildCommand, "");
    const packageJson = JSON.parse(
      readFileSync(path.join(DEPLOY, "..", "package.json"), "utf8"),
    ) as {
      scripts: { build: string };
    };
    for (const script of packageJson.scripts.build.matchAll(/scripts\/([A-Za-z0-9._-]+\.mjs)/gu)) {
      assert.match(
        buildStage,
        new RegExp(`COPY scripts/${script[1]} `, "u"),
        `${script[1]} is copied before build`,
      );
    }
    assert.match(read("compose", "docker-compose.yml"), /HAIL_BUILD_COMMIT/u);
  });

  it("notices a flag that no command has", () => {
    assert.notEqual(refusal(["worker", "--loop"]), null);
    assert.notEqual(refusal(["worker", "--capabilities", "short"]), null);
    assert.equal(refusal(["worker", "--mode", "loop"]), null);
  });

  it("the example environment files set the database URL the program reads", () => {
    for (const text of [read("compose", ".env.example"), read("systemd", "hail.env.example")]) {
      assert.ok(text.split(/\r?\n/u).includes(`${ENV_DATABASE_URL}=`));
    }
  });

  it("the run_as systemd drop-in resets every base setting named in its comment", () => {
    const base = read("systemd", "hail-worker@.service");
    const dropin = read("systemd", "hail-worker-run-as.conf");
    const baseSettings = serviceSettings(base);
    const dropinSettings = serviceSettings(dropin);
    assert.equal(baseSettings.get("StateDirectory")?.[0], "hail");
    assert.equal(dropinSettings.get("NoNewPrivileges")?.[0], "no");
    for (const setting of [
      "NoNewPrivileges",
      "PrivateDevices",
      "ProtectKernelTunables",
      "RestrictSUIDSGID",
      "LockPersonality",
    ]) {
      assert.equal(baseSettings.get(setting)?.[0], "yes");
      assert.equal(dropinSettings.get(setting)?.[0], "no");
    }
    assert.deepEqual(dropinSettings.get("ReadWritePaths"), ["/home/hail-agent /var/lib/hail"]);
  });
});
