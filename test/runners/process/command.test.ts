import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  batchCommandLine,
  findOnWindowsPath,
  nodeScriptOfShim,
  resolveCommand,
} from "../../../src/runners/process/command.js";
import type { CommandFs } from "../../../src/runners/process/command.js";

/** An invented Windows disk: path (lower-case) to content. */
function disk(files: Record<string, string>): CommandFs {
  const byPath = new Map(Object.entries(files).map(([file, text]) => [file.toLowerCase(), text]));
  return {
    isFile: (file) => byPath.has(file.toLowerCase()),
    readText: (file) => byPath.get(file.toLowerCase()) ?? null,
  };
}

const env = { Path: "C:\\tools;C:\\node", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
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
  it("never rewrites a command outside Windows", () => {
    const result = resolve("widget", ["a b", "$(x)"], disk({}), "linux");
    assert.deepEqual(result, {
      ok: true,
      file: "widget",
      args: ["a b", "$(x)"],
      verbatim: false,
      via: "direct",
    });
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
    const fs = disk({ "C:\\tools\\widget.cmd": "@echo off\r\ncall other.exe %*\r\n" });
    const result = resolve("widget", ["a & b"], fs, "win32");
    assert.ok(result.ok);
    assert.equal(result.via, "cmd");
    assert.equal(result.file, "cmd.exe");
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

  it("leaves an unknown command for the spawn to report", () => {
    const result = resolve("missing", [], disk({}), "win32");
    assert.deepEqual(result, {
      ok: true,
      file: "missing",
      args: [],
      verbatim: false,
      via: "direct",
    });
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

describe("batchCommandLine", () => {
  it("leaves no character for cmd.exe to interpret", () => {
    const line = batchCommandLine("C:\\t\\w.cmd", ['a"b', "x&y|z", "%PATH%"]);
    // Outside the wrapping quotes, every metacharacter must be preceded by a caret.
    const inner = line.slice(1, -1).replace(/\^./gu, "");
    assert.doesNotMatch(inner, /[&|<>"%()^]/u);
  });
});
