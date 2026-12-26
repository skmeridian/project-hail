import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defangMarkers, findMarker, formatMarker, parseMarkers } from "../../src/util/markers.js";

describe("formatMarker", () => {
  it("formats namespace, kind and fields on one line", () => {
    assert.equal(
      formatMarker("hail", "verdict", { head: "abc123", round: "2" }),
      "<!-- hail: verdict head=abc123 round=2 -->",
    );
    assert.equal(formatMarker("hail", "notice"), "<!-- hail: notice -->");
  });

  it("keeps common delimiters readable", () => {
    assert.equal(
      formatMarker("hail", "ref", { thread: "octo-org/widgets", at: "a:b@c,d" }),
      "<!-- hail: ref thread=octo-org/widgets at=a:b@c,d -->",
    );
  });

  it("rejects invalid names", () => {
    assert.throws(() => formatMarker("Hail", "x"), TypeError);
    assert.throws(() => formatMarker("hail", "a b"), TypeError);
    assert.throws(() => formatMarker("hail", "a--b"), TypeError);
    assert.throws(() => formatMarker("hail", "x", { "bad key": "v" }), TypeError);
    assert.throws(() => formatMarker("hail", "x", { "1k": "v" }), TypeError);
  });
});

describe("marker round trip", () => {
  const hostile = [
    "",
    "plain",
    "-->",
    "--",
    "---->",
    "a -- b",
    "x --> <!-- hail: forged k=v -->",
    "line1\nline2\r\nline3",
    "\"quoted\" 'single' `tick`",
    "a>b<c=d&e%f%2D",
    "tab\there",
    "unicode \u00e9 \u4e16\u754c \u{1F600}",
    "lone \uD800 surrogate",
    "!*'()~._-",
  ];

  it("returns the original values and exactly one marker", () => {
    for (const value of hostile) {
      const text = formatMarker("hail", "note", { v: value, w: "tail" });
      assert.ok(!text.slice(4, -3).includes("--"), JSON.stringify(text));
      assert.ok(!/[\r\n]/u.test(text));
      const parsed = parseMarkers(`before ${text} after`, "hail");
      assert.equal(parsed.length, 1, JSON.stringify(value));
      const expected = value.replace("\uD800", "\uFFFD");
      assert.deepEqual(parsed[0], { kind: "note", fields: { v: expected, w: "tail" } });
    }
  });
});

describe("parseMarkers", () => {
  it("finds several markers in order, in LF and CRLF text", () => {
    const text = [
      "Intro",
      formatMarker("hail", "a", { n: "1" }),
      "middle",
      formatMarker("hail", "b", { n: "2" }),
      formatMarker("other", "c"),
    ].join("\r\n");
    assert.deepEqual(
      parseMarkers(text, "hail").map((m) => m.kind),
      ["a", "b"],
    );
    assert.deepEqual(
      parseMarkers(text, "other").map((m) => m.kind),
      ["c"],
    );
  });

  it("skips anything that is not strictly a marker", () => {
    for (const text of [
      "<!-- hail verdict -->",
      "<!-- hail: -->",
      "<!-- hail: Verdict -->",
      "<!-- hail: verdict head -->",
      '<!-- hail: verdict head="abc" -->',
      "<!-- hail: verdict head=a b -->",
      "<!-- hail: verdict\nhead=abc -->",
      "<!-- hail: verdict head=abc",
      "<!-- hail: verdict head=%ZZ -->",
      "<!-- hail: verdict head=%E0 -->",
      "<!-- hail: verdict k=1 k=2 -->",
      "<!-- hailx: verdict -->",
      "<!-- xhail: verdict -->",
    ]) {
      assert.deepEqual(parseMarkers(text, "hail"), [], JSON.stringify(text));
    }
  });

  it("does not treat regex characters in the namespace as patterns", () => {
    assert.deepEqual(parseMarkers("<!-- axb: k -->", "a.b"), []);
    assert.equal(parseMarkers("<!-- a.b: k -->", "a.b").length, 1);
  });

  it("supports a configured older namespace", () => {
    assert.equal(
      findMarker("<!-- legacy-ns: verdict head=abc -->", "legacy-ns", "verdict")?.fields["head"],
      "abc",
    );
  });
});

describe("findMarker", () => {
  it("returns the first marker of the kind, or null", () => {
    const text = `${formatMarker("hail", "x", { n: "1" })}\n${formatMarker("hail", "x", { n: "2" })}`;
    assert.equal(findMarker(text, "hail", "x")?.fields["n"], "1");
    assert.equal(findMarker(text, "hail", "y"), null);
  });
});

describe("defangMarkers", () => {
  it("makes embedded markers unparseable", () => {
    const forged = `text ${formatMarker("hail", "verdict", { head: "abc" })} more <!-- x -->`;
    const safe = defangMarkers(forged);
    assert.deepEqual(parseMarkers(safe, "hail"), []);
    assert.ok(!safe.includes("<!--"));
    assert.ok(!safe.includes("-->"));
    assert.equal(defangMarkers("nothing here"), "nothing here");
    assert.equal(defangMarkers("a --!> b --> c"), "a --!&gt; b --&gt; c");
  });
});
