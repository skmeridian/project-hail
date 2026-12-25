import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ADMIN_TOKEN_MIN_LENGTH,
  checkAdminBearer,
  isLoopbackHost,
} from "../../src/authz/adminToken.js";

// Invented, and deliberately not shaped like any real token format.
const TOKEN = "invented-admin-token-".padEnd(ADMIN_TOKEN_MIN_LENGTH + 8, "x");

describe("checkAdminBearer", () => {
  it("accepts only the exact token with the Bearer scheme", () => {
    assert.equal(checkAdminBearer(`Bearer ${TOKEN}`, TOKEN), true);
    assert.equal(checkAdminBearer(`bearer ${TOKEN}`, TOKEN), true);
    for (const header of [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      TOKEN,
      `Basic ${TOKEN}`,
      `Bearer ${TOKEN}x`,
      `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer ${TOKEN.toUpperCase()}`,
      `Bearer ${TOKEN} extra`,
      ` Bearer ${TOKEN}`,
      `Bearer  ${TOKEN}`,
    ]) {
      assert.equal(checkAdminBearer(header, TOKEN), false, JSON.stringify(header));
    }
  });

  it("refuses everything when no usable token is configured", () => {
    const short = "x".repeat(ADMIN_TOKEN_MIN_LENGTH - 1);
    assert.equal(checkAdminBearer("Bearer ", null), false);
    assert.equal(checkAdminBearer(undefined, null), false);
    assert.equal(checkAdminBearer("Bearer x", ""), false);
    assert.equal(checkAdminBearer(`Bearer ${short}`, short), false);
    assert.equal(checkAdminBearer(`Bearer ${TOKEN}`, null), false);
  });
});

describe("isLoopbackHost", () => {
  it("recognises loopback names and addresses only", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.8.9.10", "::1", "[::1]"]) {
      assert.equal(isLoopbackHost(host), true, host);
    }
    for (const host of ["0.0.0.0", "::", "10.0.0.1", "127.0.0.1.example", "127.0.0.999", ""]) {
      assert.equal(isLoopbackHost(host), false, host);
    }
  });
});
