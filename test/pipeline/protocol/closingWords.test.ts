import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cleanClosingWords } from "../../../src/pipeline/protocol/closingWords.js";

/**
 * The phrase a code host treats as closing an issue. Independent of the
 * helper, so a change that stops defusing fails here.
 */
const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]*[<(]?(?:[\w./:-]{0,200})?(?:#|\/issues\/)[0-9]+\b/giu;

function defused(text: string): string {
  const cleaned = cleanClosingWords(text);
  assert.equal(cleaned.replaceAll("\u200B", ""), text);
  assert.equal(cleaned.match(CLOSING), null);
  assert.equal(cleanClosingWords(cleaned), cleaned);
  return cleaned;
}

describe("cleanClosingWords", () => {
  it("defuses a keyword with an issue reference, including a negation, and keeps CRLF", () => {
    const text = [
      "does not close #12",
      "Fixes octo-org/widgets#3",
      "Resolves https://github.com/octo-org/widgets/issues/9",
      "closed: #4 and fixes:#5",
      "see https://gitlab.com/octo-org/widgets/-/issues/15",
    ].join("\r\n");
    const cleaned = defused(`${text}\r\n`);
    assert.ok(cleaned.includes("\r\n"));
    assert.ok(!cleaned.includes("\n") || cleaned.includes("\r\n"));
    assert.equal(cleaned.split("\r\n").length, 6);
    assert.match(cleaned, /does not close\u200B #12/u);
    assert.match(cleaned, /Fixes\u200B octo-org\/widgets#3/u);
    assert.match(cleaned, /Resolves\u200B https:\/\/github.com\/octo-org\/widgets\/issues\/9/u);
    assert.match(cleaned, /closed\u200B: #4/u);
    assert.match(cleaned, /fixes\u200B:#5/u);
  });

  it("defuses an owner and repo, an issue URL and a bracketed URL, on one line", () => {
    const cleaned = defused(
      "It won't fix octo-org/widgets#12 or close <https://github.com/octo-org/widgets/issues/8> or resolve (https://git.example/octo-org/widgets/issues/2).",
    );
    assert.match(cleaned, /fix\u200B octo-org\/widgets#12/u);
    assert.match(cleaned, /close\u200B <https:\/\/github.com\/octo-org\/widgets\/issues\/8>/u);
    assert.match(cleaned, /resolve\u200B \(https:\/\/git.example\/octo-org\/widgets\/issues\/2\)/u);
  });

  it("leaves ordinary prose, a bare number and a keyword on the next line alone", () => {
    for (const text of [
      "close the door",
      "closing #12",
      "prefix #12",
      "see #12",
      "the resolution is fine",
      "close\r\n#12",
      "fixed the helper",
      "",
      "\r\n",
    ]) {
      assert.equal(cleanClosingWords(text), text, JSON.stringify(text));
    }
  });
});
