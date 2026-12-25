import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkConfig as checkWith,
  formatConfigCheck,
  printableUrl,
} from "../../src/config/check.js";
import { isCredentialFreeHttpUrl } from "../../src/config/schema/primitives.js";
import { assertIssue, minimal } from "./fixtures.js";
import { staffingOf } from "../../src/cli/compose/staffing.js";

const checkConfig = (source: unknown) => checkWith(source, staffingOf);

const shaped = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
/** A URL with user info, built at run time so no credential-shaped literal sits in the tree. */
const withUser = (rest: string, password = false): string =>
  `https://${(password ? ["svc", "x"] : ["svc"]).join(":")}${"@"}${rest}`;
const traces = (endpoint: string) =>
  minimal({ observability: { traces: { enabled: true, endpoint } } });

describe("URLs in configuration", () => {
  const cases: readonly [url: string, allowed: boolean][] = [
    ["https://collector.example.test/v1/traces", true],
    ["http://127.0.0.1:4318/v1/traces?tenant=widgets&page=2", true],
    ["https://collector.example.test/?author=alice&monkey=1", true],
    [withUser("collector.example.test/"), false],
    [withUser("collector.example.test/", true), false],
    ["https://collector.example.test/?token=abc", false],
    ["https://collector.example.test/?access_token=abc", false],
    ["https://collector.example.test/?api-key=abc", false],
    ["https://collector.example.test/?apikey=abc", false],
    ["https://collector.example.test/?key=abc", false],
    ["https://collector.example.test/?X-Amz-Signature=abc", false],
    ["https://collector.example.test/?sig=abc", false],
    ["https://collector.example.test/?auth=abc", false],
    ["https://collector.example.test/?password=abc", false],
    [`https://collector.example.test/?tenant=${shaped}`, false],
    [`https://collector.example.test/#${shaped}`, false],
    ["ftp://collector.example.test/", false],
    ["not a url", false],
  ];
  for (const [url, allowed] of cases) {
    it(`${allowed ? "accepts" : "refuses"} ${url.replace(shaped, "<secret-shaped>").replace(/\/\/[^/]*@/u, "//<user>@")}`, () => {
      assert.equal(isCredentialFreeHttpUrl(url), allowed);
    });
  }

  it("refuses a credential in a URL at load, naming the setting and not the value", () => {
    const issues = checkConfig(traces("https://collector.example.test/v1?token=abc123")).problems;
    assert.deepEqual(
      issues.map((issue) => issue.path),
      ["observability.traces.endpoint"],
    );
    assert.match(issues[0]?.message ?? "", /without credentials/u);
    assert.doesNotMatch(JSON.stringify(issues), /abc123/u);
    assertIssue(
      traces(withUser("collector.example.test/")),
      "observability.traces.endpoint",
      /without credentials/u,
    );
  });

  it("prints only scheme, host and path of a URL", () => {
    assert.equal(
      printableUrl(withUser("collector.example.test:4318/v1/traces?tenant=w#frag", true)),
      "https://collector.example.test:4318/v1/traces",
    );
    assert.equal(printableUrl("plain text"), "plain text");
    const opaque = ["T0", "9KQ2", "mXv7", "Lp41", "ZrB8", "wN3c"].join("");
    assert.equal(
      printableUrl(`https://hooks.example.test/services/${opaque}/notify`),
      "https://hooks.example.test/services/(hidden)/notify",
    );
    assert.equal(
      printableUrl(`https://hooks.example.test/${shaped}`),
      "https://hooks.example.test/(hidden)",
    );
    assert.equal(
      printableUrl(
        "https://git.example.test/api/v4/projects/1234567890123456789012/merge_requests",
      ),
      "https://git.example.test/api/v4/projects/1234567890123456789012/merge_requests",
    );
    assert.equal(
      printableUrl("https://git.example.test/octo-org/a-rather-long-repository-name"),
      "https://git.example.test/octo-org/a-rather-long-repository-name",
    );
    assert.equal(printableUrl("http://[bad"), "http://[bad");
    const check = checkConfig(traces("https://collector.example.test/v1/traces?tenant=widgets"));
    assert.equal(check.ok, true);
    const printed = formatConfigCheck(check);
    assert.match(
      printed,
      /observability\.traces\.endpoint = "https:\/\/collector\.example\.test\/v1\/traces"\n/u,
    );
    assert.doesNotMatch(printed, /tenant=widgets/u);
  });
});
