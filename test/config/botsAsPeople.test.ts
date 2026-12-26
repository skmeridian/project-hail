import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig, startWarnings } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";

const base = minimal();
const main = (base["forges"] as Record<string, object>)["main"];
/** One forge whose own bot is 4000 and which names two other bots, one of them with a login. */
const configured = (maintainers: unknown[], repos: Record<string, unknown> = {}) => ({
  ...base,
  forges: {
    main: {
      ...{ ...main, bot_login: "hail-bot[bot]" },
      foreign_bots: ["1002", { id: "4242", login: "Old-Bot" }],
    },
  },
  defaults: { ...(base["defaults"] as object), trust: { maintainers } },
  repos: { "octo-org/widgets": {}, ...repos },
});
const warned = (...args: Parameters<typeof configured>): string[] =>
  startWarnings(parseConfig(configured(...args))).map(({ path, message }) => `${path} ${message}`);

describe("an account that is listed as a bot and as a person", () => {
  it("is a warning that says what it cannot do and what helps", () => {
    const [text = "", ...others] = warned(["1001", "1002"]);
    assert.deepEqual(others, []);
    assert.match(
      text,
      /octo-org\/widgets.*maintainer\.users\[1\] gives a role to the account 1002,/u,
    );
    assert.match(text, /forges\.main\.foreign_bots lists as a bot.*It counts as a bot/u);
    assert.match(text, /cannot opt a pull request in, approve a merge, give a command/u);
    assert.match(text, /an account of its own, or let the person act from another account/u);
  });

  it("is found by the login too, and for Hail's own account", () => {
    assert.match(warned(["1001", { id: "7", login: "old-bot" }])[0] ?? "", /account 7,.*foreign/u);
    assert.match(warned(["1001", "4000"])[0] ?? "", /account 4000,.*forges\.main\.bot_id/u);
  });

  it("is said once, however many repositories have it, and not for one that is off", () => {
    const found = warned(["1001", "1002"], {
      "octo-org/gadgets": {},
      "octo-org/off": { mode: "off" },
    });
    assert.equal(found.length, 1);
    assert.match(found[0] ?? "", /account 1002 \(and in 1 more repositories\)/u);
  });

  it("is nothing when the lists do not meet", () => {
    assert.deepEqual(warned(["1001", { id: "1003", login: "carol" }]), []);
  });

  it("is printed by `hail config check`", () => {
    const { ok, warnings } = checkConfig(configured(["1001", "1002"]));
    assert.equal(ok, true);
    assert.equal(warnings.filter(({ message }) => message.includes("account 1002")).length, 1);
  });
});
