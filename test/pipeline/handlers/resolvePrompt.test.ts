import assert from "node:assert/strict";
import { test } from "node:test";

import {
  conflictExcerpt,
  renderResolvePrompt,
} from "../../../src/pipeline/handlers/resolvePrompt.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const conflict = (ours: string, theirs: string): string[] => [
  `<<<<<<< ${HEAD}`,
  ours,
  "=======",
  theirs,
  `>>>>>>> ${BASE}`,
];

test("shows each conflict with lines around it, and counts what is left out", () => {
  const far = Array.from({ length: 60 }, (_, at) => `line ${String(at)}`);
  for (const eol of ["\n", "\r\n"]) {
    const text = [...far, ...conflict("ours", "theirs"), ...far].join(eol);
    const shown = conflictExcerpt(text, HEAD, BASE).split("\n");
    assert.equal(shown[0], "[40 line(s) without a conflict are not shown]");
    assert.equal(shown[1], "line 40");
    assert.deepEqual(shown.slice(21, 26), conflict("ours", "theirs"));
    assert.equal(shown.at(-2), "line 19");
    assert.equal(shown.at(-1), "[40 line(s) without a conflict are not shown]");
  }
});

test("shows a file without markers whole", () => {
  assert.equal(conflictExcerpt("whole\nfile\n", HEAD, BASE), "whole\nfile\n");
});

test("names, both sides and git's words are data, and the run's values are the host's", () => {
  const pull = new FakeCodeHost().addPr();
  const rendered = renderResolvePrompt({
    pull: { ...pull, title: "TITLE-MARK", headBranch: "BRANCH-MARK" },
    ...{ headSha: HEAD, baseSha: BASE, nonce: "n1-0123456789abcdef" },
    conflict: {
      files: [{ path: "src/PATH-MARK.ts", text: conflict("OURS-MARK", "THEIRS-MARK").join("\n") }],
      lockfiles: ["LOCK-MARK.lock"],
      withoutCommand: [],
      account: ["CONFLICT (modify/delete): GIT-MARK"],
    },
    instructions: { specLines: [] },
    settings: { template: "# Role: conflict resolver", maxDataChars: 100_000 },
  });
  const data = rendered.text.indexOf("## Data");
  const run = rendered.text.indexOf("## Run");
  for (const mark of ["TITLE", "BRANCH", "PATH", "OURS", "THEIRS", "GIT", "LOCK"]) {
    const at = rendered.text.indexOf(`${mark}-MARK`);
    assert.ok(at > data && at < run, mark);
  }
  assert.ok(rendered.text.slice(run).includes(BASE));
});

test("says of a file that is not text that it is not shown", () => {
  const rendered = renderResolvePrompt({
    pull: new FakeCodeHost().addPr(),
    ...{ headSha: HEAD, baseSha: BASE, nonce: "n1-0123456789abcdef" },
    conflict: {
      files: [{ path: "logo.bin", text: null }],
      lockfiles: [],
      withoutCommand: [],
      account: [],
    },
    instructions: { specLines: [] },
    settings: { template: "# Role: conflict resolver", maxDataChars: 100_000 },
  });
  assert.match(rendered.text, /logo\.bin\n\n\[not text, not shown\]/u);
});
