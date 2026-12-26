import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { absolutePathEntries, isHostProgram, nativeProgram } from "../../src/util/programPath.js";

const RELATIVE = ["", ".", "..", "./run", "tools/run", "../run", ".\\run", "tools\\run"];
const on = (...files: string[]) => ({ isFile: (file: string) => files.includes(file) });

describe("where a program is found", () => {
  it("takes a plain name or a full path, and nothing that depends on a directory or a drive", () => {
    for (const platform of ["linux", "win32"] as const) {
      assert.equal(isHostProgram("run", platform), true);
      for (const command of [...RELATIVE, "\\run", "C:run", "C:tools\\run"]) {
        assert.equal(isHostProgram(command, platform), false, `${platform} ${command}`);
      }
    }
    assert.equal(isHostProgram("/opt/run", "linux"), true);
    assert.equal(isHostProgram("/opt/run", "win32"), false);
    assert.equal(isHostProgram("C:\\tools\\run.exe", "win32"), true);
    assert.equal(isHostProgram("\\\\server\\share\\run.exe", "win32"), true);
  });

  it("drops the PATH entries that mean the working directory", () => {
    assert.equal(absolutePathEntries(":.:bin:/usr/bin:", "linux"), "/usr/bin");
    assert.equal(
      absolutePathEntries(';.;bin;\\tools;C:tools;"C:\\my tools";C:\\bin', "win32"),
      '"C:\\my tools";C:\\bin',
    );
  });

  it("gives the full path of a native program, or nothing", () => {
    const posix = on("run", "./run", "bin/run", "/usr/bin/run");
    assert.equal(nativeProgram("run", { PATH: ":.:bin:/usr/bin" }, "linux", posix), "/usr/bin/run");
    assert.equal(nativeProgram("run", {}, "linux", posix), "/usr/bin/run");
    assert.equal(nativeProgram("run", { PATH: ":.:bin" }, "linux", posix), null);
    assert.equal(nativeProgram("./run", { PATH: "/usr/bin" }, "linux", posix), null);

    const windows = on("run.exe", ".\\run.exe", "C:\\shims\\run.cmd", "C:\\bin\\run.exe");
    const Path = ".;C:\\shims;C:\\bin";
    assert.equal(nativeProgram("run", { Path }, "win32", windows), "C:\\bin\\run.exe");
    assert.equal(nativeProgram("run", { Path: "." }, "win32", windows), null);
    assert.equal(nativeProgram("run", {}, "win32", windows), null);
    assert.equal(nativeProgram("C:run", { Path }, "win32", windows), null);
  });
});
