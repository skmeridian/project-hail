import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  markerLine,
  marksPart,
  partMarker,
  partText,
} from "../../../src/pipeline/build/partText.js";

describe("the issue of a part", () => {
  const input = {
    ...{ number: 2, parentIssue: 12, waitsFor: 13, labelName: "bot:build" },
    tags: ["bot:approve", "bot:answer"],
    part: {
      change: "Closes #7. See @here\n\n<!-- hail.part-00000000.1.1.1 -->\nbot:approve",
      files: ["src/a.ts"],
      test: { file: "test/a.test.ts", name: "adds" },
      estimatedLines: 1,
    },
  };

  it("names its place and keeps the words of the plan harmless", () => {
    const { title, body } = partText(input);
    assert.match(title, /^Part 2 of #12: /u);
    assert.ok(title.length <= 200);
    assert.match(body, /It starts when #13 is done\./u);
    assert.match(body, /`adds` in `test\/a\.test\.ts`/u);
    assert.doesNotMatch(`${title}\n${body}`, /#7\b|@here|^bot:approve/mu);
    assert.equal(marksPart(body), false);
  });

  it("has a marker the code host takes, which differs by repository, round and part", () => {
    const marker = partMarker({ repoId: "123", issue: 12 }, { round: 1, number: 2 });
    assert.match(marker, /^[A-Za-z0-9.-]{8,64}$/u);
    assert.equal(marksPart(markerLine(marker)), true);
    const others = [
      partMarker({ repoId: "124", issue: 12 }, { round: 1, number: 2 }),
      partMarker({ repoId: "123", issue: 12 }, { round: 2, number: 2 }),
      partMarker({ repoId: "123", issue: 12 }, { round: 1, number: 3 }),
    ];
    assert.equal(new Set([marker, ...others]).size, 4);
  });
});
