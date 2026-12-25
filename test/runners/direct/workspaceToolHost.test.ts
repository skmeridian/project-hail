import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { parseAllowedCommand } from "../../../src/runners/direct/commandPolicy.js";
import type { AllowedCommand } from "../../../src/runners/direct/commandPolicy.js";
import { ToolError } from "../../../src/runners/direct/toolHost.js";
import type { ToolHost } from "../../../src/runners/direct/toolHost.js";
import { createWorkspaceToolHost } from "../../../src/runners/direct/workspaceToolHost.js";
import type { WorkspaceToolOptions } from "../../../src/runners/direct/workspaceToolHost.js";
import { FakeProcessHost } from "./fakes.js";

const live = new AbortController().signal;

/** A throwaway directory tree: `base/repo` is the workspace, `base/outside` is everything else. */
let base = "";
let repo = "";
let outside = "";
/**
 * False only on a Windows host that lacks the privilege to create a FILE
 * symbolic link. Directory links never depend on it: on Windows they are
 * junctions, which need no privilege, so every escape through a directory
 * link is tested on every operating system.
 */
let fileLinks = true;
const NO_FILE_LINKS =
  "file symbolic links need a privilege this Windows host lacks; the junction cases of this test ran";

async function write(root: string, relative: string, content: string | Buffer): Promise<void> {
  const target = path.join(root, ...relative.split("/"));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function link(target: string, at: string, kind: "file" | "dir"): Promise<void> {
  if (kind === "dir") {
    await fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir");
    return;
  }
  try {
    await fs.symlink(target, at, "file");
  } catch (error) {
    const eperm =
      typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
    // Anywhere but Windows a refused link is a broken test host, not a reason to test less.
    if (!eperm || process.platform !== "win32") throw error;
    fileLinks = false;
  }
}

before(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "hail-toolhost-"));
  repo = path.join(base, "repo");
  outside = path.join(base, "outside");
  await write(repo, "README.md", "# Widgets\n\nA small service.\n");
  await write(repo, "src/app.ts", "export const port = 8080;\nexport const name = 'widgets';\n");
  await write(repo, "src/windows.txt", "first\r\nsecond\r\nthird\r\n");
  await write(repo, "src/lib/util.ts", "export function widgetCount() {\n  return 3;\n}\n");
  await write(repo, "assets/logo.bin", Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
  await write(repo, "node_modules/dep/index.js", "module.exports = 'widgets';\n");
  await write(repo, ".git/config", "[remote]\n\turl = widgets\n");
  await write(repo, ".git/hooks/pre-commit", "#!/bin/sh\n");
  await write(outside, "secret.txt", "outside-only widgets\n");
  await write(outside, "dir/inner.txt", "outside-only widgets\n");
  await link(path.join(outside, "secret.txt"), path.join(repo, "link-to-file"), "file");
  await link(path.join(outside, "dir"), path.join(repo, "link-to-dir"), "dir");
  await link(path.join(repo, ".git"), path.join(repo, "link-to-vcs"), "dir");
  await link(path.join(repo, "src", "app.ts"), path.join(repo, "link-inside"), "file");
  await link(path.join(repo, "node_modules"), path.join(repo, "link-to-deps"), "dir");
});

after(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

function host(
  profile: "read-only" | "workspace-write",
  options: WorkspaceToolOptions = {},
): ToolHost {
  return createWorkspaceToolHost({ cwd: repo, profile }, options);
}

async function code(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    assert.ok(error instanceof ToolError, String(error));
    return error.code;
  }
  return "accepted";
}

describe("workspace tool host: reading", () => {
  it("reads a file, a line range, and CRLF text without stray carriage returns", async () => {
    const whole = await host("read-only").readFile({ path: "src/app.ts" });
    assert.deepEqual(whole, {
      text: "export const port = 8080;\nexport const name = 'widgets';",
      firstLine: 1,
      lastLine: 2,
      totalLines: 2,
      truncated: false,
    });
    const range = await host("read-only").readFile({
      path: "src/windows.txt",
      startLine: 2,
      maxLines: 1,
    });
    assert.deepEqual(
      [range.text, range.firstLine, range.lastLine, range.totalLines],
      ["second", 2, 2, 3],
    );
  });

  it("caps what one read returns and says so", async () => {
    await write(
      repo,
      "src/long.txt",
      Array.from({ length: 200 }, (_, i) => `line ${String(i)}`).join("\n"),
    );
    const capped = await host("read-only", { limits: { maxOutputChars: 100 } }).readFile({
      path: "src/long.txt",
    });
    assert.equal(capped.truncated, true);
    assert.ok(capped.text.length <= 100);
    assert.ok(capped.lastLine < capped.totalLines);
    assert.equal(
      await code(
        host("read-only", { limits: { maxFileBytes: 10 } }).readFile({ path: "src/long.txt" }),
      ),
      "too-large",
    );
  });

  it("refuses a binary file, a directory and a missing file", async () => {
    assert.equal(
      await code(host("read-only").readFile({ path: "assets/logo.bin" })),
      "invalid-input",
    );
    assert.equal(await code(host("read-only").readFile({ path: "src" })), "invalid-input");
    assert.equal(await code(host("read-only").readFile({ path: "src/none.ts" })), "not-found");
  });

  it("lists a directory sorted, without version-control metadata, up to the cap", async () => {
    const listing = await host("read-only").listDir({ path: "." });
    const names = listing.entries.map((entry) => entry.name);
    assert.ok(!names.includes(".git"));
    assert.deepEqual(
      listing.entries.filter((entry) => ["README.md", "src"].includes(entry.name)),
      [
        { name: "README.md", kind: "file" },
        { name: "src", kind: "dir" },
      ],
    );
    assert.deepEqual([...names].sort(), names);
    const capped = await host("read-only", { limits: { maxDirEntries: 2 } }).listDir({ path: "." });
    assert.deepEqual([capped.entries.length, capped.truncated], [2, true]);
    assert.equal(await code(host("read-only").listDir({ path: "nope" })), "not-found");
    assert.equal(await code(host("read-only").listDir({ path: "README.md" })), "invalid-input");
  });

  it("searches literal text, skipping metadata, ignored directories, binaries and links", async () => {
    const found = await host("read-only").search({ query: "WIDGETS" }, live);
    assert.deepEqual(
      found.matches.map((match) => `${match.path}:${String(match.line)}`),
      ["README.md:1", "src/app.ts:2"],
    );
    const exact = await host("read-only").search({ query: "WIDGETS", caseSensitive: true }, live);
    assert.deepEqual(exact.matches, []);
    const scoped = await host("read-only").search({ query: "widgetCount", path: "src/lib" }, live);
    assert.deepEqual(scoped.matches, [
      { path: "src/lib/util.ts", line: 1, text: "export function widgetCount() {" },
    ]);
    const single = await host("read-only").search({ query: "8080", path: "src/app.ts" }, live);
    assert.equal(single.matches.length, 1);
  });

  it("treats the query as text, never as a pattern", async () => {
    const result = await host("read-only").search({ query: "(a+)+$" }, live);
    assert.deepEqual(result.matches, []);
    const dots = await host("read-only").search({ query: "return 3;" }, live);
    assert.equal(dots.matches.length, 1);
  });

  it("caps matches and files scanned, and stops when aborted", async () => {
    const few = await host("read-only", { limits: { maxSearchMatches: 1 } }).search(
      { query: "e" },
      live,
    );
    assert.deepEqual([few.matches.length, few.truncated], [1, true]);
    const shallow = await host("read-only", { limits: { maxSearchFiles: 1 } }).search(
      { query: "e" },
      live,
    );
    assert.equal(shallow.truncated, true);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(host("read-only").search({ query: "e" }, controller.signal));
  });
});

describe("workspace tool host: staying inside the workspace", () => {
  it("refuses every lexical escape for every tool", async () => {
    const tools = host("workspace-write");
    for (const escape of [
      "../outside/secret.txt",
      "..",
      "src/../../outside",
      path.join(outside, "secret.txt"),
      "..\\outside\\secret.txt",
    ]) {
      assert.equal(await code(tools.readFile({ path: escape })), "outside-workspace", escape);
      assert.equal(await code(tools.listDir({ path: escape })), "outside-workspace", escape);
      assert.equal(
        await code(tools.search({ query: "x", path: escape }, live)),
        "outside-workspace",
        escape,
      );
      assert.equal(
        await code(tools.applyEdit({ path: escape, oldText: "", newText: "x" })),
        "outside-workspace",
        escape,
      );
    }
  });

  it("refuses version-control metadata for reads and writes", async () => {
    const tools = host("workspace-write");
    assert.equal(await code(tools.readFile({ path: ".git/config" })), "forbidden-path");
    assert.equal(await code(tools.listDir({ path: ".git" })), "forbidden-path");
    assert.equal(await code(tools.search({ query: "url", path: ".git" }, live)), "forbidden-path");
    assert.equal(
      await code(
        tools.applyEdit({ path: ".git/hooks/post-checkout", oldText: "", newText: "#!/bin/sh\n" }),
      ),
      "forbidden-path",
    );
    await assert.rejects(fs.stat(path.join(repo, ".git", "hooks", "post-checkout")));
  });

  it("refuses a link that leads outside, for a file and for a directory", async (t) => {
    const tools = host("workspace-write");
    assert.equal(
      await code(tools.readFile({ path: "link-to-dir/inner.txt" })),
      "outside-workspace",
    );
    assert.equal(await code(tools.listDir({ path: "link-to-dir" })), "outside-workspace");
    assert.equal(
      await code(tools.search({ query: "widgets", path: "link-to-dir" }, live)),
      "outside-workspace",
    );
    assert.equal(
      await code(
        tools.applyEdit({
          path: "link-to-dir/inner.txt",
          oldText: "outside-only",
          newText: "changed",
        }),
      ),
      "outside-workspace",
    );
    assert.equal(
      await code(tools.applyEdit({ path: "link-to-dir/new.txt", oldText: "", newText: "x" })),
      "outside-workspace",
    );
    assert.equal(
      await fs.readFile(path.join(outside, "dir", "inner.txt"), "utf8"),
      "outside-only widgets\n",
    );
    await assert.rejects(fs.stat(path.join(outside, "dir", "new.txt")));
    if (!fileLinks) return t.diagnostic(NO_FILE_LINKS);
    assert.equal(await code(tools.readFile({ path: "link-to-file" })), "outside-workspace");
    assert.equal(
      await code(
        tools.applyEdit({ path: "link-to-file", oldText: "outside-only", newText: "changed" }),
      ),
      "outside-workspace",
    );
    assert.equal(
      await fs.readFile(path.join(outside, "secret.txt"), "utf8"),
      "outside-only widgets\n",
    );
  });

  it("refuses a link into version-control metadata and never writes through any link", async (t) => {
    const tools = host("workspace-write");
    assert.equal(await code(tools.readFile({ path: "link-to-vcs/config" })), "forbidden-path");
    assert.equal(
      await code(
        tools.applyEdit({ path: "link-to-vcs/hooks/pre-push", oldText: "", newText: "x" }),
      ),
      "forbidden-path",
    );
    await assert.rejects(fs.stat(path.join(repo, ".git", "hooks", "pre-push")));
    if (!fileLinks) return t.diagnostic(NO_FILE_LINKS);
    // A link that stays inside may be read, but an edit must name the real file.
    assert.equal((await tools.readFile({ path: "link-inside" })).totalLines, 2);
    assert.equal(
      await code(tools.applyEdit({ path: "link-inside", oldText: "8080", newText: "9090" })),
      "outside-workspace",
    );
  });

  it("never follows a link while searching the whole workspace", async () => {
    const result = await host("read-only").search({ query: "outside-only" }, live);
    assert.deepEqual(result.matches, []);
  });
});

describe("workspace tool host: editing", () => {
  it("refuses every write in a read-only run and changes nothing", async () => {
    const tools = host("read-only", {
      processHost: new FakeProcessHost(),
      commands: [{ command: "git", args: [{ kind: "literal", value: "status" }] }],
    });
    assert.equal(tools.canWrite, false);
    assert.deepEqual(tools.commands, []);
    assert.equal(
      await code(tools.applyEdit({ path: "src/app.ts", oldText: "8080", newText: "1" })),
      "not-allowed",
    );
    assert.equal(
      await code(tools.applyEdit({ path: "new.txt", oldText: "", newText: "x" })),
      "not-allowed",
    );
    assert.equal(
      await code(tools.runCommand({ command: "git", args: ["status"] }, live)),
      "not-allowed",
    );
    assert.match(await fs.readFile(path.join(repo, "src", "app.ts"), "utf8"), /8080/u);
    await assert.rejects(fs.stat(path.join(repo, "new.txt")));
  });

  it("replaces exactly one occurrence and insists the text is unique", async () => {
    const tools = host("workspace-write");
    await write(repo, "edit/a.txt", "alpha\nbeta\nalpha\n");
    assert.equal(
      await code(tools.applyEdit({ path: "edit/a.txt", oldText: "alpha", newText: "x" })),
      "invalid-input",
    );
    assert.equal(
      await code(tools.applyEdit({ path: "edit/a.txt", oldText: "gamma", newText: "x" })),
      "not-found",
    );
    assert.deepEqual(
      await tools.applyEdit({ path: "edit/a.txt", oldText: "beta\nalpha", newText: "BETA" }),
      { created: false },
    );
    assert.equal(await fs.readFile(path.join(repo, "edit", "a.txt"), "utf8"), "alpha\nBETA\n");
  });

  it("matches LF text against a CRLF file and keeps the file's line endings", async () => {
    await write(repo, "edit/crlf.txt", "one\r\ntwo\r\nthree\r\n");
    await host("workspace-write").applyEdit({
      path: "edit/crlf.txt",
      oldText: "one\ntwo",
      newText: "1\n2",
    });
    assert.equal(
      await fs.readFile(path.join(repo, "edit", "crlf.txt"), "utf8"),
      "1\r\n2\r\nthree\r\n",
    );
  });

  it("creates a new file, with parents, and refuses to overwrite one that exists", async () => {
    const tools = host("workspace-write");
    assert.deepEqual(
      await tools.applyEdit({ path: "edit/new/deep.txt", oldText: "", newText: "fresh\n" }),
      { created: true },
    );
    assert.equal(await fs.readFile(path.join(repo, "edit", "new", "deep.txt"), "utf8"), "fresh\n");
    assert.equal(
      await code(tools.applyEdit({ path: "edit/new/deep.txt", oldText: "", newText: "again" })),
      "invalid-input",
    );
    assert.equal(
      await code(tools.applyEdit({ path: "edit/none.txt", oldText: "x", newText: "y" })),
      "not-found",
    );
    assert.equal(
      await code(tools.applyEdit({ path: ".", oldText: "", newText: "y" })),
      "invalid-input",
    );
  });

  it("refuses a file that shares its content through a hard link, and leaves both names alone", async () => {
    const tools = host("workspace-write");
    await write(outside, "store/shared.js", "module.exports = 1;\n");
    await fs.mkdir(path.join(repo, "edit"), { recursive: true });
    await fs.link(path.join(outside, "store", "shared.js"), path.join(repo, "edit", "shared.js"));
    assert.equal(
      await code(tools.applyEdit({ path: "edit/shared.js", oldText: "1", newText: "2" })),
      "forbidden-path",
    );
    assert.equal(
      await fs.readFile(path.join(outside, "store", "shared.js"), "utf8"),
      "module.exports = 1;\n",
    );
  });

  it("replaces a file by rename, so content reachable under another name is never rewritten", async () => {
    const tools = host("workspace-write");
    await write(repo, "edit/renamed.txt", "before\n");
    const target = path.join(repo, "edit", "renamed.txt");
    const before = await fs.stat(target, { bigint: true });
    // An open handle keeps the ORIGINAL file's content reachable, as a link made after the check
    // would. Windows does not let an open file be replaced, so there the file identity must do.
    const original = process.platform === "win32" ? undefined : await fs.open(target, "r");
    try {
      await tools.applyEdit({ path: "edit/renamed.txt", oldText: "before", newText: "after" });
      assert.equal(await fs.readFile(target, "utf8"), "after\n");
      const after = await fs.stat(target, { bigint: true });
      // A different file now carries the name: the old one was replaced, not rewritten.
      assert.notEqual(after.ino, before.ino);
      if (original !== undefined) {
        assert.equal(await original.readFile("utf8"), "before\n");
        assert.equal(after.mode, before.mode);
      }
    } finally {
      await original?.close();
    }
    const leftovers = (await fs.readdir(path.join(repo, "edit"))).filter((name) =>
      name.startsWith(".hail-edit-"),
    );
    assert.deepEqual(leftovers, []);
  });

  it("denies every write under a dependency store, by name, by spelling and through a link", async () => {
    const tools = host("workspace-write", { protectedDirs: ["third_party"] });
    const refused: [string, string, string][] = [
      ["node_modules/dep/index.js", "widgets", "poisoned"],
      ["node_modules/dep/new.js", "", "x"],
      ["packages/a/node_modules/x.js", "", "x"],
      ["NODE_MODULES/dep/index.js", "widgets", "poisoned"],
      ["node_modules./dep/new.js", "", "x"],
      [".pnpm-store/v3/file", "", "x"],
      [".venv/lib/site.py", "", "x"],
      ["third_party/lib.c", "", "x"],
      ["link-to-deps/dep/index.js", "widgets", "poisoned"],
      ["link-to-deps/dep/new.js", "", "x"],
    ];
    for (const [target, oldText, newText] of refused) {
      assert.equal(
        await code(tools.applyEdit({ path: target, oldText, newText })),
        "forbidden-path",
        target,
      );
    }
    assert.equal(
      await fs.readFile(path.join(repo, "node_modules", "dep", "index.js"), "utf8"),
      "module.exports = 'widgets';\n",
    );
    await assert.rejects(fs.stat(path.join(repo, "node_modules", "dep", "new.js")));
    // Reading an installed dependency stays possible: only writes are denied.
    assert.equal((await tools.readFile({ path: "node_modules/dep/index.js" })).totalLines, 1);
  });

  it("refuses content over the file size limit", async () => {
    const tools = host("workspace-write", { limits: { maxFileBytes: 20 } });
    assert.equal(
      await code(tools.applyEdit({ path: "edit/big.txt", oldText: "", newText: "x".repeat(21) })),
      "too-large",
    );
    await write(repo, "edit/grow.txt", "0123456789");
    assert.equal(
      await code(tools.applyEdit({ path: "edit/grow.txt", oldText: "0", newText: "x".repeat(15) })),
      "too-large",
    );
  });
});

describe("workspace tool host: commands", () => {
  const commands: AllowedCommand[] = [
    ["git", "add", "--", "{paths}"],
    ["git", "commit", "-m", "{text}"],
    ["git", "diff", "--stat"],
    ["lint-all"],
  ].map((entry) => parseAllowedCommand(entry, { sandboxed: false }));

  it("runs only an allow-listed command, as an argument array in the workspace root", async () => {
    const processHost = new FakeProcessHost({ stdout: ["ok 1"], stderr: ["warn"] });
    const tools = host("workspace-write", { processHost, commands, commandEnv: { PATH: "bin" } });
    assert.deepEqual(tools.commands, [
      "git add -- {paths}",
      "git commit -m {text}",
      "git diff --stat",
      "lint-all",
    ]);
    const result = await tools.runCommand(
      { command: "git", args: ["commit", "-m", "fix: a; rm -rf / && echo $HOME"] },
      live,
    );
    assert.deepEqual(result, {
      exitCode: 0,
      output: "ok 1\nwarn\n",
      truncated: false,
      timedOut: false,
    });
    const spec = processHost.spawned[0];
    assert.equal(spec?.command, "git");
    // The message is one argument, metacharacters and all; nothing is joined into a command line.
    assert.deepEqual(spec.args, ["commit", "-m", "fix: a; rm -rf / && echo $HOME"]);
    assert.equal(spec.cwd, await fs.realpath(repo));
    assert.deepEqual(spec.env, { PATH: "bin" });
    assert.equal(spec.limits?.wallClockMs, 120_000);

    await tools.runCommand(
      { command: "git", args: ["add", "--", "src\\app.ts", "./README.md"] },
      live,
    );
    // Paths are passed on normalised, one argument each.
    assert.deepEqual(processHost.spawned[1]?.args, ["add", "--", "src/app.ts", "README.md"]);
  });

  it("matches the whole argument vector: an entry is never a prefix", async () => {
    const processHost = new FakeProcessHost();
    const tools = host("workspace-write", { processHost, commands });
    const refused: [string, string[]][] = [
      // Extra arguments after a complete shape.
      ["git", ["diff", "--stat", "--output=../../outside/x"]],
      ["git", ["commit", "-m", "fix", "--no-verify"]],
      ["git", ["commit", "-m", "fix", "--amend"]],
      ["lint-all", ["--fix"]],
      // Too few.
      ["git", ["commit", "-m"]],
      ["git", ["add", "--"]],
      ["git", ["diff"]],
      // Options before the subcommand, the classic alias and configuration escapes.
      ["git", ["-c", "alias.x=!sh -c id", "x"]],
      ["git", ["-c", "core.hooksPath=x", "commit", "-m", "fix"]],
      ["git", ["-C", ".", "push"]],
      // A placeholder value is never an option.
      ["git", ["commit", "-m", "--amend"]],
      ["git", ["commit", "-m", "-F/etc/hostname"]],
      ["git", ["commit", "-m", ""]],
      ["git", ["add", "--", "--force"]],
      ["git", ["add", "--", "src/app.ts", "-A"]],
      // A path value stays in the workspace and out of version-control metadata.
      ["git", ["add", "--", "../outside/secret.txt"]],
      ["git", ["add", "--", "/etc/hostname"]],
      ["git", ["add", "--", "C:\\Windows\\win.ini"]],
      ["git", ["add", "--", ".git/config"]],
      ["git", ["add", "--", ":(top)x"]],
      // Other subcommands and other programs.
      ["git", ["push", "origin", "main"]],
      ["git", []],
      ["sh", ["-c", "git diff --stat"]],
      ["git diff", ["--stat"]],
      ["./git", ["diff", "--stat"]],
      ["GIT", ["diff", "--stat"]],
    ];
    for (const [command, args] of refused) {
      assert.equal(
        await code(tools.runCommand({ command, args }, live)),
        "not-allowed",
        `${command} ${args.join(" ")}`,
      );
    }
    assert.equal(
      await code(tools.runCommand({ command: "git", args: ["commit", "-m", "a\0b"] }, live)),
      "invalid-input",
    );
    assert.deepEqual(processHost.spawned, []);
  });

  it("starts every command through the sandbox wrapper when one is configured", async () => {
    const processHost = new FakeProcessHost();
    const sandboxed = [parseAllowedCommand(["pnpm", "test"], { sandboxed: true })];
    const tools = host("workspace-write", {
      processHost,
      commands: sandboxed,
      sandbox: { command: "sandbox-run", args: ["--no-network", "--"] },
    });
    await tools.runCommand({ command: "pnpm", args: ["test"] }, live);
    assert.equal(processHost.spawned[0]?.command, "sandbox-run");
    assert.deepEqual(processHost.spawned[0]?.args, ["--no-network", "--", "pnpm", "test"]);
    assert.equal(
      await code(tools.runCommand({ command: "pnpm", args: ["test", "--", "x"] }, live)),
      "not-allowed",
    );
  });

  it("offers no command tool without a process host or without an allow-list", async () => {
    const none = host("workspace-write", { commands });
    assert.deepEqual(none.commands, []);
    assert.equal(
      await code(none.runCommand({ command: "lint-all", args: [] }, live)),
      "not-allowed",
    );
    const empty = host("workspace-write", { processHost: new FakeProcessHost() });
    assert.equal(
      await code(empty.runCommand({ command: "lint-all", args: [] }, live)),
      "not-allowed",
    );
  });

  it("caps output and reports a timeout and a failed launch", async () => {
    const noisy = new FakeProcessHost({
      stdout: Array.from({ length: 50 }, () => "x".repeat(10)),
      exit: { exitCode: 1 },
    });
    const capped = await host("workspace-write", {
      processHost: noisy,
      commands,
      limits: { maxOutputChars: 60 },
    }).runCommand({ command: "lint-all", args: [] }, live);
    assert.deepEqual(
      [capped.exitCode, capped.truncated, capped.output.length <= 60],
      [1, true, true],
    );

    const slow = new FakeProcessHost({ exit: { exitCode: null, timedOut: true } });
    const timedOut = await host("workspace-write", {
      processHost: slow,
      commands,
      limits: { commandTimeoutMs: 5 },
    }).runCommand({ command: "lint-all", args: [] }, live);
    assert.equal(timedOut.timedOut, true);
    assert.equal(slow.spawned[0]?.limits?.wallClockMs, 5);

    const broken = new FakeProcessHost({
      exit: { exitCode: null, launchError: "ENOENT /usr/local/bin/lint-all" },
    });
    const tools = host("workspace-write", { processHost: broken, commands });
    await assert.rejects(
      tools.runCommand({ command: "lint-all", args: [] }, live),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, "failed");
        assert.ok(!error.message.includes("/usr/local"));
        return true;
      },
    );
  });
});
