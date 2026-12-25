import assert from "node:assert/strict";
import { it } from "node:test";

import { isLineAnchored } from "../../src/util/lineAnchor.js";

it("takes a pattern that only the beginning of a line can match", () => {
  for (const source of [
    "^Reviewed commit: ([0-9a-f]+)",
    "^\\*\\*Reviewed commit:\\*\\* ([0-9a-f]+)",
    "^(?:Reviewed|Checked) commit: ([0-9a-f]+)",
    "^\\s*[*_]{0,2}Reviewed: ([0-9a-f]+)",
    "^\u2705 Reviewed: ([0-9a-f]+)",
    "^Reviewed\\|checked ([0-9a-f]+)",
    "^(?:Reviewed (?:the|a)|Checked) commit: ([0-9a-f]+)",
    "^(?:Reviewed|Checked)\\s+([0-9a-f]+)",
    "^Reviewed\\b.*([0-9a-f]+)",
    "^Commit\\b:?\\s*([0-9a-f]+)",
    "^Reviewed",
  ]) {
    assert.equal(isLineAnchored(source), true, source);
  }
});

it("refuses a pattern that can match inside a line", () => {
  for (const source of [
    "Reviewed commit: ([0-9a-f]+)",
    "(?:^)Reviewed: ([0-9a-f]+)",
    "^Reviewed: ([0-9a-f]+)|commit",
    "^.*Reviewed: ([0-9a-f]+)",
    "^(?:(.*))Reviewed: x",
    "^[^x]*Reviewed: ([0-9a-f]+)",
    "^[\\s\\S]*Reviewed: ([0-9a-f]+)",
    "^\\S*Reviewed: ([0-9a-f]+)",
    "^\\s*.*Reviewed: ([0-9a-f]+)",
    "^\\s*[^>]*Reviewed: ([0-9a-f]+)",
    "^\\*\\*.*Reviewed: ([0-9a-f]+)",
    "^>? ?Reviewed: ([0-9a-f]+)",
    "^(?:Reviewed|.*) commit: ([0-9a-f]+)",
    "^(?:Reviewed)?.*: ([0-9a-f]+)",
    "^R?e?.*: ([0-9a-f]+)",
    "^Re?.*: ([0-9a-f]+)",
    "^Re.*commit: ([0-9a-f]+)",
    "^Re\\s*.*commit: ([0-9a-f]+)",
    "^(?:Re|Ch)-?.*commit: ([0-9a-f]+)",
    "^Re\\D*([0-9a-f]+)",
    "^\\s*Reviewed[^]*?([0-9a-f]+)",
    "^Reviewed[\\s\\S]*?([0-9a-f]+)",
    "^Reviewed(?s:.)*?([0-9a-f]+)",
    "^(?:Re|Ch).*commit: ([0-9a-f]+)",
    "^(?:Reviewed the|Ch.*) commit: ([0-9a-f]+)",
    "^\\w+ commit: ([0-9a-f]+)",
    "^([0-9a-f]+)",
  ]) {
    assert.equal(isLineAnchored(source), false, source);
  }
});
