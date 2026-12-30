import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { checkConfig } from "../../src/config/check.js";

const minimal = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
const withPush = (readers: string): string =>
  `${minimal}\nwebsite:\n  push:\n    url: https://status.example.com/snapshot\n    every: 2m\n    readers:\n${readers}`;

it("checks website reader ids, uniqueness, and configured repository names", () => {
  assert.equal(checkConfig(`${minimal}\nwebsite: {}\n`).ok, true);
  const valid = checkConfig(
    withPush('      - accounts: ["1001"]\n        repos: [OCTO-ORG/widgets]\n'),
  );
  assert.equal(valid.ok, true);
  const tooLong = checkConfig(
    withPush(`      - accounts: ["${"1".repeat(21)}"]\n        repos: all\n`),
  );
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.problems.map(({ message }) => message).join(" "), /at most 20/u);
  const duplicate = checkConfig(
    withPush(
      '      - accounts: ["1001"]\n        repos: all\n      - accounts: ["1001"]\n        repos: all\n',
    ),
  );
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.problems.map(({ message }) => message).join(" "), /one view/u);
  const twice = checkConfig(withPush('      - accounts: ["1001", "1001"]\n        repos: all\n'));
  assert.equal(twice.ok, false);
  const often = withPush('      - accounts: ["1001"]\n        repos: all\n').replace("2m", "1m");
  assert.equal(checkConfig(often).ok, false, "more often than the timer");
  const broken = withPush('      - accounts: ["1001"]\n        repos: all\n').replace(
    "2m",
    "120001ms",
  );
  assert.equal(checkConfig(broken).ok, false, "the report holds whole seconds");
  const missing = checkConfig(
    withPush('      - accounts: ["1001"]\n        repos: [octo-org/missing]\n'),
  );
  assert.equal(missing.ok, false);
  assert.match(missing.problems.map(({ message }) => message).join(" "), /under repos/u);
});

it("warns when enabled website changes have no public key", () => {
  const result = checkConfig(`${minimal}\nwebsite:\n  changes:\n    enabled: true\n`);
  assert.equal(result.ok, true);
  assert.ok(
    result.warnings.some(
      ({ path, message }) =>
        path === "website.changes.public_keys" &&
        message.includes("no change from the website can arrive"),
    ),
  );
});

it("takes a public key of the website and still refuses a private one", () => {
  const key = Buffer.from("0123456789abcdefghijklmnopqrstuv").toString("base64url");
  const good = (text: string): boolean =>
    checkConfig(`${minimal}\nwebsite:\n  changes:\n    public_keys: ["${text}"]\n`).ok;
  assert.equal(good(`ed25519-public:${key}`), true);
  assert.equal(good(`ed25519-private:${key}`), false);
  assert.equal(good(key), false);
});
