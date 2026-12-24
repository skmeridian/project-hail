import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { format, inspect } from "node:util";

import { Secret, SECRET_PLACEHOLDER } from "../../src/secrets/index.js";
import { inventedValue } from "../fakes/secrets.js";

const value = inventedValue("wrapper");
const secret = new Secret(value);

/** Fails when the raw value is anywhere in the text. */
function assertClean(text: string): void {
  assert.equal(text.includes(value), false, "the raw value leaked");
}

describe("Secret", () => {
  it("gives the value back only through reveal", () => {
    assert.equal(secret.reveal(), value);
  });

  it("does not leak through string conversion, template strings or concatenation", () => {
    assert.equal(String(secret), SECRET_PLACEHOLDER);
    assert.equal(`${secret as unknown as string}`, SECRET_PLACEHOLDER);
    assert.equal((secret as unknown as string) + "", SECRET_PLACEHOLDER);
    assert.equal(["a", secret].join("-"), `a-${SECRET_PLACEHOLDER}`);
    assertClean(`token=${secret as unknown as string}`);
  });

  it("does not leak through JSON.stringify, alone or nested", () => {
    assert.equal(JSON.stringify(secret), JSON.stringify(SECRET_PLACEHOLDER));
    const nested = JSON.stringify({ auth: { token: secret }, list: [secret] }, null, 2);
    assertClean(nested);
    assert.equal(nested.includes(SECRET_PLACEHOLDER), true);
  });

  it("does not leak through util.inspect, util.format or deep inspection", () => {
    assert.equal(inspect(secret), SECRET_PLACEHOLDER);
    assertClean(inspect({ nested: { secret } }, { depth: null, showHidden: true }));
    assertClean(inspect(secret, { showHidden: true, getters: true, showProxy: true }));
    assertClean(format("%s %o %O %j", secret, secret, secret, secret));
  });

  it("does not leak through an Error message, stack or cause", () => {
    const error = new Error(`login failed with ${secret as unknown as string}`, { cause: secret });
    assertClean(error.message);
    assertClean(error.stack ?? "");
    assertClean(inspect(error));
    assertClean(String(error));
  });

  it("exposes no enumerable, own or spreadable property holding the value", () => {
    assert.deepEqual(Object.keys(secret), []);
    assert.deepEqual(Object.getOwnPropertyNames(secret), []);
    assert.deepEqual({ ...secret }, {});
    assertClean(JSON.stringify(Object.entries(secret)));
    assert.equal(Object.isFrozen(secret), true);
  });

  it("compares by value without revealing", () => {
    assert.equal(secret.equals(new Secret(value)), true);
    assert.equal(secret.equals(new Secret(`${value}x`)), false);
    assert.equal(new Secret("").isEmpty, true);
    assert.equal(secret.isEmpty, false);
  });
});
