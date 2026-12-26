import assert from "node:assert/strict";
import { mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";

import { readReport } from "../../../src/cli/compose/reportFile.js";
import { useTempRoot } from "../../util/fsRemove.support.js";

const REPORT = '<testsuite><testcase name="counts" file="a.test.ts"/></testsuite>';
const temp = useTempRoot("report-file");

it("reads a report only from a regular file of a limited size", async () => {
  const dir = await temp.dir("files");
  const at = (name: string): string => path.join(dir, name);
  await writeFile(at("good"), REPORT);
  assert.deepEqual(await readReport("junit", at("good")), {
    tests: [{ path: ["", "counts"], places: ["a.test.ts"], outcome: "passed" }],
    otherFailures: false,
  });
  assert.equal(await readReport("junit", at("none")), null);
  await mkdir(at("directory"));
  assert.equal(await readReport("junit", at("directory")), null);
  const large = await open(at("large"), "w");
  await large.write(REPORT);
  await large.write(" ", 16 * 1024 * 1024);
  await large.close();
  assert.equal(await readReport("junit", at("large")), null);
  const linked = await symlink(at("good"), at("link")).then(
    () => true,
    // Windows lets only some accounts make one.
    () => false,
  );
  if (linked) assert.equal(await readReport("junit", at("link")), null);
  await rm(dir, { recursive: true });
});

it("loads nothing that a report names", async () => {
  const dir = await temp.dir("entities");
  await writeFile(path.join(dir, "secret"), "from elsewhere");
  const file = path.join(dir, "report");
  await writeFile(
    file,
    `<?xml version="1.0"?><!DOCTYPE t [<!ENTITY x SYSTEM "secret">]><testsuite><testcase name="&x;"/></testsuite>`,
  );
  const report = await readReport("junit", file);
  assert.deepEqual(
    report?.tests.map((test) => test.path.at(-1)),
    ["&x;"],
  );
  await rm(dir, { recursive: true });
});
