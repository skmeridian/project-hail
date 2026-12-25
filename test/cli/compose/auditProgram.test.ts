import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findAuditProgram } from "../../../src/cli/compose/auditProgram.js";
import type { ProgramFs } from "../../../src/cli/compose/auditProgram.js";

/** A file system with these files; `links` maps a path to where it leads. */
const files = (names: readonly string[], links: Record<string, string> = {}): ProgramFs => ({
  isFile: (file) => names.includes(file),
  realPath: (file) => links[file] ?? file,
});

describe("findAuditProgram", () => {
  const posix = (command: string, PATH: string, fs: ProgramFs): string | null =>
    findAuditProgram(
      command,
      { env: { PATH }, platform: "linux", untrusted: ["/srv/work", "/srv/host"] },
      fs,
    );
  const windows = (command: string, Path: string, fs: ProgramFs): string | null =>
    findAuditProgram(command, { env: { Path }, platform: "win32", untrusted: ["D:\\work"] }, fs);

  it("answers with a full path, by name or by path", () => {
    const fs = files(["/usr/bin/widget"]);
    assert.equal(posix("widget", "/opt/bin:/usr/bin", fs), "/usr/bin/widget");
    assert.equal(posix("/usr/bin/widget", "", fs), "/usr/bin/widget");
    const win = files(["C:\\tools\\widget.cmd"]);
    assert.equal(windows("widget", 'C:\\other;"C:\\tools"', win), "C:\\tools\\widget.cmd");
    assert.equal(windows("C:\\tools\\widget.cmd", "", win), "C:\\tools\\widget.cmd");
  });

  it("ignores relative PATH entries and refuses relative programs", () => {
    const fs = files(["widget", "./widget", "bin/widget", "/widget"]);
    for (const PATH of ["", ":", ".", "bin", "./bin:"])
      assert.equal(posix("widget", PATH, fs), null);
    for (const name of ["", "./widget", "bin/widget"]) assert.equal(posix(name, "", fs), null);
    const win = files(["widget.exe", ".\\widget.exe", "\\tools\\widget.exe"]);
    for (const Path of ["", ".", "\\tools", "C:tools"]) {
      assert.equal(windows("widget", Path, win), null);
    }
    assert.equal(windows("\\tools\\widget.exe", "", win), null);
  });

  it("refuses a program in a directory that holds pull requests, also behind a link", () => {
    const fs = files(["/srv/work/jobs/1/widget", "/usr/bin/widget"], {
      "/usr/bin/widget": "/srv/work/jobs/1/widget",
    });
    assert.equal(posix("/srv/work/jobs/1/widget", "", fs), null);
    assert.equal(posix("widget", "/usr/bin", fs), null);
    const win = files(["d:\\WORK\\a\\widget.exe"]);
    assert.equal(windows("d:\\WORK\\a\\widget.exe", "", win), null);
  });

  it("finds nothing while PATH leads into such a directory, because helpers are looked up there too", () => {
    const fs = files(["/usr/bin/widget"], { "/opt/linked": "/srv/work/bin" });
    assert.equal(posix("widget", "/usr/bin:/srv/work/bin", fs), null);
    assert.equal(posix("widget", "/usr/bin:/opt/linked", fs), null);
    assert.equal(posix("widget", "/usr/bin:/srv/workshop", fs), "/usr/bin/widget");
  });
});
