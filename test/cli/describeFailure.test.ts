import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeFailure } from "../../src/cli/commands/migrate.js";
import { TransientError } from "../../src/core/types.js";

/** An error as the driver throws it: its text names the host, the user or the statement. */
const coded = (code: string): Error =>
  Object.assign(new Error("invented-user at db.invalid:5432"), { code });

describe("describeFailure", () => {
  it("says what is wrong with the way to the database, and names the setting", () => {
    assert.equal(
      describeFailure(coded("28P01")),
      "the database refused the user or the password in HAIL_DATABASE_URL, 28P01",
    );
    assert.match(describeFailure(coded("3D000")), /named in HAIL_DATABASE_URL does not exist/u);
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"]) {
      const text = describeFailure(coded(code));
      assert.match(text, /^no database answers at the host and port in HAIL_DATABASE_URL, E/u);
      assert.equal(describeFailure(new TransientError("gone", { cause: coded(code) })), text);
    }
    assert.match(describeFailure(new Error("timeout expired")), /^no database answers/u);
  });

  it("says no more than the kind and the code of anything else, and never the driver's text", () => {
    assert.equal(describeFailure(coded("42601")), "Error 42601");
    assert.equal(describeFailure(new TypeError("invented-user")), "TypeError");
    assert.equal(describeFailure("text"), "unknown error");
    assert.equal(
      describeFailure(new TransientError("invented", { cause: new Error("invented-user") })),
      "TransientError",
    );
    for (const code of ["28P01", "3D000", "ECONNREFUSED", "42601"]) {
      assert.doesNotMatch(describeFailure(coded(code)), /invented|invalid|5432/u);
    }
  });
});
