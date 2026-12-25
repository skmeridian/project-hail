import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLASSIFY_TAIL_CHARS, classifyExit } from "../../../src/runners/spec/classify.js";
import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import { exampleSpec, exit } from "./example.js";

const spec = parseAdapterSpec(exampleSpec);
const errorEvent = (message: string): string => JSON.stringify({ type: "error", message });

describe("classifyExit", () => {
  it("maps a captured status to a class, with the provider's reset time", () => {
    const stderr = "Error: request failed (status 429)\nYour quota resets at 2026-12-24T18:00:00Z";
    assert.deepEqual(classifyExit(spec, exit({ stderr })), {
      class: "usage-exhausted",
      detail: "request failed (status 429)",
      resetAt: new Date("2026-12-24T18:00:00Z"),
    });
    const auth = classifyExit(spec, exit({ stderr: "request failed (status 401)" }));
    assert.equal(auth.class, "auth");
    assert.equal(auth.resetAt, undefined);
    const outdated = classifyExit(spec, exit({ stderr: "request failed (status 426)" }));
    assert.equal(outdated.class, "outdated");
  });

  it("falls through when the capture has no mapping", () => {
    const verdict = classifyExit(spec, exit({ stderr: "request failed (status 500)" }));
    assert.deepEqual(verdict, { class: "failed" });
  });

  it("is `failed` by default: nothing is inferred from an exit code or from silence", () => {
    assert.deepEqual(classifyExit(spec, exit({ exitCode: 137 })), { class: "failed" });
    assert.deepEqual(classifyExit(spec, exit({ timedOut: true })), { class: "failed" });
  });

  it("reads the CLI's own error events, not the model's prose", () => {
    const prose = JSON.stringify({
      type: "message",
      parts: [{ kind: "text", text: "The retry path logs 'request failed (status 429)'." }],
    });
    assert.deepEqual(classifyExit(spec, exit({ stdout: prose })), { class: "failed" });
    const stdout = `${prose}\r\n${errorEvent("request failed (status 429)")}\r\n`;
    assert.equal(classifyExit(spec, exit({ stdout })).class, "usage-exhausted");
    const failedFinal = JSON.stringify({
      type: "done",
      failed: true,
      answer: "server is overloaded",
    });
    assert.equal(classifyExit(spec, exit({ stdout: failedFinal })).class, "capacity");
  });

  it("honours `unless`, `self_exited_only` and `streams`", () => {
    const busy = classifyExit(spec, exit({ stderr: "The server is overloaded." }));
    assert.equal(busy.class, "capacity");
    const quota = classifyExit(spec, exit({ stderr: "server is overloaded (quota)" }));
    assert.equal(quota.class, "failed");
    assert.equal(classifyExit(spec, exit({ stderr: "Not signed in." })).class, "auth");
    const killed = exit({ stderr: "Not signed in.", idleKilled: true });
    assert.equal(classifyExit(spec, killed).class, "failed");
    const onStdout = exit({ stdout: errorEvent("not signed in") });
    assert.equal(classifyExit(spec, onStdout).class, "failed");
  });

  it("never returns a breaker class for a run the host killed, whatever the rule says", () => {
    const stderr = "request failed (status 429)";
    for (const killed of [{ timedOut: true }, { idleKilled: true }, { postFinalKilled: true }]) {
      assert.deepEqual(classifyExit(spec, exit({ stderr, ...killed })), { class: "failed" });
      const auth = exit({ stderr: "request failed (status 401)", ...killed });
      assert.deepEqual(classifyExit(spec, auth), { class: "failed" });
      // A transient class opens no breaker, so it is still read.
      const busy = exit({ stderr: "server is overloaded", ...killed });
      assert.equal(classifyExit(spec, busy).class, "capacity");
    }
  });

  it("scans stdout of a plain-text CLI only when a rule names it", () => {
    const text = (streams?: ("stderr" | "stdout")[]) =>
      parseAdapterSpec({
        ...exampleSpec,
        output: { format: "text", final: { from: ["text-all"] } },
        failures: [
          {
            class: "auth",
            pattern: "^not signed in",
            ...(streams === undefined ? {} : { streams }),
          },
        ],
      });
    const prose = exit({ stdout: "not signed in" });
    assert.equal(classifyExit(text(), prose).class, "failed");
    assert.equal(classifyExit(text(), exit({ stderr: "not signed in" })).class, "auth");
    assert.equal(classifyExit(text(["stdout"]), prose).class, "auth");
  });

  it("honours exit codes", () => {
    const coded = parseAdapterSpec({
      ...exampleSpec,
      failures: [{ class: "outdated", pattern: "upgrade", exit_codes: [3] }],
    });
    assert.equal(
      classifyExit(coded, exit({ exitCode: 3, stderr: "please upgrade" })).class,
      "outdated",
    );
    assert.equal(
      classifyExit(coded, exit({ exitCode: 1, stderr: "please upgrade" })).class,
      "failed",
    );
    assert.equal(classifyExit(coded, exit({ exitCode: null, stderr: "upgrade" })).class, "failed");
  });

  it("parses epoch reset times and ignores unreadable ones", () => {
    const epoch = parseAdapterSpec({
      ...exampleSpec,
      failures: [
        {
          class: "usage-exhausted",
          pattern: "limit reached",
          reset: { pattern: "reset=(\\S+)", as: "epoch-seconds" },
        },
      ],
    });
    const ok = classifyExit(epoch, exit({ stderr: "limit reached reset=1798000000" }));
    assert.deepEqual(ok.resetAt, new Date(1_798_000_000_000));
    const bad = classifyExit(epoch, exit({ stderr: "limit reached reset=soon" }));
    assert.equal(bad.class, "usage-exhausted");
    assert.equal(bad.resetAt, undefined);
  });

  it("scans only the tail of a stream and bounds the detail", () => {
    const early = `request failed (status 429)\n${"x".repeat(CLASSIFY_TAIL_CHARS)}`;
    assert.equal(classifyExit(spec, exit({ stderr: early })).class, "failed");
    const long = parseAdapterSpec({
      ...exampleSpec,
      failures: [{ class: "capacity", pattern: "busy[\\s\\S]*" }],
    });
    const verdict = classifyExit(long, exit({ stderr: `busy\n${"y ".repeat(500)}` }));
    assert.equal(verdict.detail?.length, 160);
  });
});
