import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ciRerunNotes } from "../../src/config/checks/ciReruns.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";

const configured = (allow: boolean | undefined, repo: Record<string, unknown>, kind = "github") =>
  parseConfig(
    minimal({
      secrets: { bot: "env:BOT", hook: "env:HOOK" },
      forges: {
        main: {
          ...{ kind, auth: { type: "token", token: "${secret:bot}" }, bot_id: "4000" },
          webhook: { secret: "${secret:hook}" },
          ...(allow === undefined ? {} : { allow_ci_reruns: allow }),
        },
      },
      repos: { "octo-org/widgets": repo },
    }),
  );
const queue = { merge: { mode: "queue" } };

describe("allow_ci_reruns", () => {
  it("is off unless set, and a merge queue then gets one note that says so", () => {
    const config = configured(undefined, queue);
    assert.equal(config.forges["main"]?.allow_ci_reruns, false);
    const notes = ciRerunNotes(config);
    assert.deepEqual(
      notes.map(({ path }) => path),
      ["forges.main.allow_ci_reruns"],
    );
    assert.match(notes[0]?.message ?? "", /Actions: write/u);
  });

  it("gets no note when it is on, or when nothing would be run again", () => {
    assert.deepEqual(ciRerunNotes(configured(true, queue)), []);
    assert.deepEqual(ciRerunNotes(configured(false, { merge: { mode: "direct" } })), []);
    const none = { ...queue, checks: { rerun: { infrastructure: 0 } } };
    assert.deepEqual(ciRerunNotes(configured(false, none)), []);
  });

  it("is refused for another kind of forge", () => {
    assert.throws(() => configured(true, queue, "gitlab"), /allow_ci_reruns/u);
  });
});
