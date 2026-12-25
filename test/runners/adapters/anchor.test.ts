import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  afterStatus,
  anyOf,
  atLineStart,
  LINE_START,
} from "../../../src/runners/adapters/anchor.js";

const re = (source: string): RegExp => new RegExp(source, "imu");

describe("LINE_START", () => {
  const phrase = re(atLineStart("not logged in"));

  it("accepts the phrase alone, after a timestamp, after a level, or after both", () => {
    for (const line of [
      "Not logged in.",
      "error: not logged in",
      "Error: not logged in",
      "API Error: not logged in",
      "[ERROR] not logged in",
      "[error]: not logged in",
      "fatal: not logged in",
      "warning: not logged in",
      "12:00:00 not logged in",
      "12:00:00.123 error: not logged in",
      "[2026-12-24 12:00:00] [error] not logged in",
      "2026-12-24T12:00:00Z error: not logged in",
      "2026-12-24T12:00:00.123456+01:00 fatal: not logged in",
      "first line\r\nerror: not logged in",
    ]) {
      assert.ok(phrase.test(line), line);
    }
  });

  it("has no free prefix: anything else before the phrase does not match", () => {
    for (const line of [
      " not logged in",
      "> not logged in",
      "- not logged in",
      "* not logged in",
      "1. not logged in",
      "'not logged in'",
      '"not logged in"',
      "`not logged in`",
      "| not logged in",
      "... not logged in",
      "\u001b[31mnot logged in",
      "12345678901234 not logged in",
      "++++++++++++++++not logged in",
      "note: not logged in",
      "error in handler: not logged in",
      "failed: not logged in",
      "error:  not logged in",
      "error: error: not logged in",
      "12:00:00 12:00:00 not logged in",
      "error: 12:00:00 not logged in",
      "the test expects: not logged in",
    ]) {
      assert.equal(phrase.test(line), false, line);
    }
    assert.ok(!LINE_START.includes("{0,16}"));
  });
});

describe("afterStatus", () => {
  const status = re(afterStatus("authentication_error|overloaded_error"));

  it("is anchored on its own and needs the status first, then the JSON body with the code", () => {
    assert.ok(afterStatus("x").startsWith("^"));
    for (const line of [
      '401 {"type":"error","error":{"type":"authentication_error"}}',
      'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
      'unexpected status 529 Overloaded: {"error":{"type":"overloaded_error"}}',
      'status code: 401 {"error":{"type":"authentication_error"}}',
      '12:00:00 error: 401 Unauthorized {"error":{"type":"authentication_error"}}',
    ]) {
      assert.ok(status.test(line), line);
    }
  });

  it("matches neither a status nor a code in the middle of a line", () => {
    for (const line of [
      'the fixture replays 401 {"error":{"type":"authentication_error"}}',
      'see status 401 {"error":{"type":"authentication_error"}}',
      'request to the provider failed with status 401 {"type":"authentication_error"}',
      "401 authentication_error",
      "401 the handler maps authentication_error to a retry",
      '401 {"note":"mentions authentication_error in prose"}',
      'authentication_error {"status":401}',
      '4010 {"error":{"type":"authentication_error"}}',
      '401 {"error":{"type":"some_other_error"}}',
    ]) {
      assert.equal(status.test(line), false, line);
    }
  });

  it("keeps every alternative anchored when patterns are joined", () => {
    const joined = re(anyOf(atLineStart("not logged in"), afterStatus("authentication_error")));
    assert.ok(joined.test("not logged in"));
    assert.ok(joined.test('401 {"type":"authentication_error"}'));
    assert.equal(joined.test("it said not logged in"), false);
    assert.equal(joined.test('it said 401 {"type":"authentication_error"}'), false);
  });
});
