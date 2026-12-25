import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DescendantLog,
  WINDOWS_START_SLACK_MS,
  ancestryOf,
  isInsideDir,
  parseLsofCwd,
  sweepCandidates,
} from "../../../src/runners/process/strays.js";
import type { ProcessRow } from "../../../src/runners/process/tree.js";
import { noteStarted, stillTheirs } from "./support.js";

const T0 = 1_000_000;
const row = (pid: number, ppid: number, startedAtMs: number | null = T0 + 10_000): ProcessRow => ({
  pid,
  ppid,
  startedAtMs,
});

describe("DescendantLog", () => {
  it("records children and grandchildren of the root", () => {
    const log = new DescendantLog(100, T0);
    const rows = [row(100, 1, T0), row(101, 100), row(102, 101), row(900, 1)];
    log.observe(rows);
    assert.deepEqual(log.survivors(rows), [101, 102]);
  });

  it("still knows a descendant after its parent chain is gone", () => {
    const log = new DescendantLog(100, T0);
    log.observe([row(100, 1, T0), row(101, 100), row(102, 101)]);
    // The root and the middle process exited; the grandchild was re-parented.
    const later = [row(102, 1), row(900, 1)];
    log.observe(later);
    assert.deepEqual(log.survivors(later), [102]);
  });

  it("finds children that keep a dead root's id as their parent", () => {
    const log = new DescendantLog(100, T0);
    const rows = [row(101, 100), row(102, 101)];
    log.observe(rows);
    assert.deepEqual(log.survivors(rows), [101, 102]);
  });

  it("ignores a process older than its supposed parent, or of unknown age", () => {
    const log = new DescendantLog(100, T0);
    const rows = [row(100, 1, T0), row(101, 100, T0 - 60_000), row(102, 100, null)];
    log.observe(rows);
    assert.deepEqual(log.survivors(rows), []);
  });

  it("does not follow a root id that a stranger now carries", () => {
    const log = new DescendantLog(100, T0);
    const rows = [row(100, 1, T0 + 3_600_000), row(101, 100, T0 + 3_600_500)];
    log.observe(rows);
    assert.deepEqual(log.survivors(rows), []);
  });

  it("spares the children of a stranger that took an ended root's pid within a second", () => {
    // Windows gives a freed pid to the next process at once: the root ran for 700 ms.
    const log = new DescendantLog(100, T0, WINDOWS_START_SLACK_MS);
    const rows = [row(100, 1, T0 + 900), row(101, 100, T0 + 300), row(555, 100, T0 + 1_200)];
    log.observe(rows, T0 + 700);
    assert.deepEqual(log.survivors(rows), [101], "only the root's own leftover");
    // The stranger has ended too, and its child still names the pid as its parent.
    const later = [row(556, 100, T0 + 1_300)];
    log.observe(later, T0 + 700);
    assert.deepEqual(log.survivors(later), []);
  });

  it("tells a reused descendant pid apart within a second where start times are exact", () => {
    const log = new DescendantLog(100, T0, WINDOWS_START_SLACK_MS);
    log.observe([row(100, 1, T0), row(101, 100, T0 + 200)]);
    const reused = [row(100, 1, T0), row(101, 1, T0 + 900), row(555, 101, T0 + 1_000)];
    assert.deepEqual(log.survivors(reused), []);
    log.observe(reused);
    assert.deepEqual(log.survivors(reused), []);
  });

  it("forgets a recorded pid that was reused, and never reports it", () => {
    const log = new DescendantLog(100, T0);
    log.observe([row(100, 1, T0), row(101, 100)]);
    const reused = [row(101, 1, T0 + 3_600_000), row(555, 101, T0 + 3_600_100)];
    assert.deepEqual(log.survivors(reused), []);
    log.observe(reused);
    assert.deepEqual(log.survivors(reused), []);
  });
});

describe("the proof that a test left nothing running", () => {
  it("does not call a process that took a noted pid later a survivor", () => {
    const noted = Date.now();
    noteStarted(4001);
    noteStarted(4002);
    const rows = [row(4001, 1, noted - 300), row(4002, 1, noted + 5_000), row(4003, 1, noted)];
    const slack = WINDOWS_START_SLACK_MS;
    assert.deepEqual(stillTheirs([4001, 4002, 4003], rows, slack), [4001, 4003]);
    assert.deepEqual(stillTheirs([4002], null, slack), [4002], "no table: assume the worst");
  });
});

describe("working-directory sweep helpers", () => {
  it("decides containment per platform", () => {
    assert.equal(isInsideDir("/work/job-1", "/work/job-1", "linux"), true);
    assert.equal(isInsideDir("/work/job-1", "/work/job-1/src", "linux"), true);
    assert.equal(isInsideDir("/work/job-1", "/work/job-10", "linux"), false);
    assert.equal(isInsideDir("/work/job-1", "/work", "linux"), false);
    assert.equal(isInsideDir("/work/job-1", "/work/JOB-1", "linux"), false);
    assert.equal(isInsideDir("C:\\Work\\job-1", "c:\\work\\JOB-1\\src", "win32"), true);
    assert.equal(isInsideDir("C:\\Work\\job-1", "D:\\Work\\job-1", "win32"), false);
  });

  it("never offers the host, its ancestors, old processes or pid 1 as candidates", () => {
    const rows = [
      row(1, 0, T0 + 50_000),
      row(10, 1, T0 + 50_000),
      row(20, 10, T0 + 50_000),
      row(30, 1, T0 - 50_000),
      row(31, 1, null),
      row(40, 1, T0 + 50_000),
    ];
    assert.deepEqual(
      [...ancestryOf(rows, 20)].sort((a, b) => a - b),
      [0, 1, 10, 20],
    );
    assert.deepEqual(sweepCandidates(rows, T0, 20), [40]);
  });

  it("reads lsof field output with LF or CRLF", () => {
    assert.deepEqual(
      [...parseLsofCwd("p4242\nfcwd\nn/work/job-1\r\np4243\r\nn/elsewhere\n")],
      [
        [4242, "/work/job-1"],
        [4243, "/elsewhere"],
      ],
    );
  });
});
