import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  batchCommandLine,
  findOnWindowsPath,
  nodeScriptOfShim,
  quoteArgument,
  resolveCommand,
} from "../../../src/runners/process/command.js";
import type { CommandFs } from "../../../src/runners/process/command.js";
import { assertLinear } from "../../util/growth.js";

/** An invented Windows disk: path (lower-case) to content. */
function disk(files: Record<string, string>): CommandFs {
  const byPath = new Map(Object.entries(files).map(([file, text]) => [file.toLowerCase(), text]));
  return {
    isFile: (file) => byPath.has(file.toLowerCase()),
    readText: (file) => byPath.get(file.toLowerCase()) ?? null,
  };
}

const env = {
  Path: "C:\\tools;C:\\node",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  SystemRoot: "C:\\Windows",
};
const CMD = "C:\\Windows\\System32\\cmd.exe";
const LAUNCHER_SHIM = [
  "@ECHO off",
  "SETLOCAL",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  ")",
  '"%_prog%"  "%dp0%\\node_modules\\widget\\bin\\cli.js" %*',
  "",
].join("\r\n");

function resolve(command: string, args: string[], fs: CommandFs, platform: NodeJS.Platform) {
  return resolveCommand({ command, args, cwd: "C:\\work", env, platform }, fs);
}

describe("resolveCommand", () => {
  it("resolves a bare name through absolute PATH entries only, outside Windows", () => {
    const posix = (command: string, PATH: string, files: Record<string, string>) =>
      resolveCommand(
        { command, args: ["a b", "$(x)"], cwd: "/work/job", env: { PATH }, platform: "linux" },
        disk(files),
      );
    assert.deepEqual(posix("widget", "/opt/bin:/usr/bin", { "/usr/bin/widget": "" }), {
      ok: true,
      file: "/usr/bin/widget",
      args: ["a b", "$(x)"],
      verbatim: false,
      via: "direct",
    });
    // An empty or relative entry means the working directory, which is the workspace.
    const planted = { "/work/job/widget": "", "/work/job/bin/widget": "", widget: "" };
    for (const PATH of ["", ":", ".", "bin", ".:bin::/usr/bin"]) {
      assert.deepEqual(posix("widget", PATH, planted), {
        ok: false,
        error: "spawn widget ENOENT",
      });
    }
    // A command given with a directory is taken as written, and must exist.
    assert.equal(posix("./widget", "", planted).ok && true, true);
    assert.equal(posix("/usr/bin/absent", "/usr/bin", planted).ok, false);
  });

  it("fails on a command that is not found instead of leaving the search to the system", () => {
    assert.deepEqual(resolve("widget", [], disk({}), "win32"), {
      ok: false,
      error: "spawn widget ENOENT",
    });
  });

  it("skips PATH entries that are not absolute on Windows", () => {
    const fs = disk({
      "C:\\work\\bin\\widget.exe": "",
      "bin\\widget.exe": "",
      "\\work\\bin\\widget.exe": "",
      "\\\\server\\share\\widget.exe": "",
    });
    assert.equal(
      findOnWindowsPath("widget", "C:\\work", { ...env, Path: "\\\\server\\share" }, fs),
      "\\\\server\\share\\widget.exe",
    );
    // "\\work\\bin" and "/work/bin" have no drive: they are relative to the current drive.
    const relative = { ...env, Path: "bin;.;;.\\bin;\\work\\bin;/work/bin;C:bin" };
    assert.equal(findOnWindowsPath("widget", "C:\\work", relative, fs), null);
    assert.equal(
      resolveCommand(
        { command: "widget", args: [], cwd: "C:\\work", env: relative, platform: "win32" },
        fs,
      ).ok,
      false,
    );
  });

  it("never falls back to a bare cmd.exe or powershell.exe", () => {
    const batch = disk({ "C:\\tools\\widget.cmd": "@echo off\r\n" });
    assert.deepEqual(resolve("widget", [], batch, "win32"), {
      ok: false,
      error: "spawn cmd.exe ENOENT",
    });
    const script = disk({ "C:\\tools\\widget.ps1": "" });
    assert.deepEqual(resolve("widget", [], script, "win32"), {
      ok: false,
      error: "spawn powershell.exe ENOENT",
    });
    // A relative ComSpec is not trusted; the one under SystemRoot is used.
    const withCmd = disk({ "C:\\tools\\widget.cmd": "@echo off\r\n", [CMD]: "", "cmd.exe": "" });
    const result = resolveCommand(
      {
        command: "widget",
        args: [],
        cwd: "C:\\work",
        env: { ...env, ComSpec: "cmd.exe" },
        platform: "win32",
      },
      withCmd,
    );
    assert.equal(result.ok && result.file, CMD);
  });

  it("starts a native executable directly, found through the child's PATH and PATHEXT", () => {
    const fs = disk({ "C:\\tools\\widget.exe": "" });
    const result = resolve("widget", ["x"], fs, "win32");
    assert.deepEqual(result, {
      ok: true,
      file: "C:\\tools\\widget.exe",
      args: ["x"],
      verbatim: false,
      via: "direct",
    });
  });

  it("does not look in the working directory for a bare name", () => {
    const fs = disk({ "C:\\work\\widget.cmd": "@echo planted" });
    assert.equal(findOnWindowsPath("widget", "C:\\work", env, fs), null);
    assert.equal(findOnWindowsPath(".\\widget", "C:\\work", env, fs), "C:\\work\\widget.cmd");
  });

  it("bypasses a launcher shim and starts Node on its script", () => {
    const fs = disk({
      "C:\\tools\\widget.cmd": LAUNCHER_SHIM,
      "C:\\tools\\node_modules\\widget\\bin\\cli.js": "",
      "C:\\node\\node.exe": "",
    });
    const result = resolve("widget", ["a & b"], fs, "win32");
    assert.deepEqual(result, {
      ok: true,
      file: "C:\\node\\node.exe",
      args: ["C:\\tools\\node_modules\\widget\\bin\\cli.js", "a & b"],
      verbatim: false,
      via: "node-script",
    });
  });

  it("falls back to cmd.exe for any other batch file, with escaped arguments", () => {
    const fs = disk({ "C:\\tools\\widget.cmd": "@echo off\r\ncall other.exe %*\r\n", [CMD]: "" });
    const result = resolve("widget", ["a & b"], fs, "win32");
    assert.ok(result.ok);
    assert.equal(result.via, "cmd");
    assert.equal(result.file, CMD);
    assert.equal(result.verbatim, true);
    assert.deepEqual(result.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(result.args[3], batchCommandLine("C:\\tools\\widget.cmd", ["a & b"]));
  });

  it("refuses a line break headed for a batch file", () => {
    const fs = disk({ "C:\\tools\\widget.cmd": "@echo off\r\n" });
    const result = resolve("widget", ["one\ntwo"], fs, "win32");
    assert.equal(result.ok, false);
  });

  it("runs a PowerShell script through -File, arguments kept as an array", () => {
    const fs = disk({ "C:\\tools\\widget.ps1": "", "C:\\tools\\pwsh.exe": "" });
    const result = resolve("widget", ["a b"], fs, "win32");
    assert.ok(result.ok);
    assert.equal(result.via, "powershell");
    assert.equal(result.file, "C:\\tools\\pwsh.exe");
    assert.deepEqual(result.args.slice(-3), ["-File", "C:\\tools\\widget.ps1", "a b"]);
    assert.equal(result.verbatim, false);
  });
});

describe("nodeScriptOfShim", () => {
  it("reads the script of a launcher shim", () => {
    assert.equal(nodeScriptOfShim(LAUNCHER_SHIM), "node_modules\\widget\\bin\\cli.js");
  });

  it("declines shims it does not fully understand", () => {
    assert.equal(nodeScriptOfShim("@echo off\r\nwidget.exe %*\r\n"), null);
    assert.equal(nodeScriptOfShim(`@SET NODE_PATH=C:\\x\r\n${LAUNCHER_SHIM}`), null);
    assert.equal(
      nodeScriptOfShim('node "%~dp0\\a.js" %*\r\nnode "%~dp0\\b.js" %*\r\n'),
      null,
      "two different targets",
    );
  });
});

describe("quoteArgument", () => {
  it("doubles backslashes before a quote and at the end only", () => {
    const cases: readonly (readonly [string, string])[] = [
      ...([
        ["", '""'],
        ["a b", '"a b"'],
        ["a\\b", '"a\\b"'],
        ["a\\", '"a\\\\"'],
      ] as const),
      ...([
        ['a"b', '"a\\"b"'],
        ['a\\"b', '"a\\\\\\"b"'],
        ['\\\\x"', '"\\\\x\\""'],
      ] as const),
    ];
    for (const [arg, quoted] of cases) assert.equal(quoteArgument(arg), quoted, arg);
  });

  it("takes time that grows with the argument", () => {
    assertLinear((text) => quoteArgument(`${text}x`), ["\\", '"', '\\"', "\\a"]);
  });
});

describe("batchCommandLine", () => {
  it("leaves no character for cmd.exe to interpret", () => {
    const line = batchCommandLine("C:\\t\\w.cmd", ['a"b', "x&y|z", "%PATH%"]);
    // Outside the wrapping quotes, every metacharacter must be preceded by a caret.
    const inner = line.slice(1, -1).replace(/\^./gu, "");
    assert.doesNotMatch(inner, /[&|<>"%()^]/u);
  });
});
