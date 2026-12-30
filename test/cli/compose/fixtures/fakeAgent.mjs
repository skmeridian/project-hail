// A stand-in for an agent CLI, run as a real child process by agentStep.dbtest.ts.
// It calls no model. It reads the prompt from stdin, records what it could see
// in a file, and answers in the result protocol.
//
//   node fakeAgent.mjs <mode> <record file> [<file to wait for before it answers>]
//   node fakeAgent.mjs <mode> <record file> [<file> <its new content>]
//
// With a file and its new content it plays a person who edits a file while the agent runs.
// Modes: `review` answers with one finding; `pass` with none; `judge` with one until the widget is closed;
// `relent` with one the first time and none after it; `decline` leaves F1 as it is, by the description's `Spec:` line; `fix` closes the widget in a
// commit and says so, with another value each round; `fix-tested` also adds a test that it names;
// `plan` plans the widget; `build` writes it, still open, with a test;
// `fix-script` also edits what the test command runs; `exhausted` reports a used-up
// allowance; `settle` keeps both sides of a conflict in `src/gadget.ts`; `leave` leaves it to a person; `hang` prints nothing until it is killed.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, record, watched, content] = process.argv.slice(2);
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const file = "src/widget.ts";
const seen = {
  mode,
  pid: process.pid,
  cwd: process.cwd(),
  env: process.env,
  file: existsSync(file) ? readFileSync(file, "utf8") : null,
  spec: prompt.includes("Keep the widget small"),
};
appendFileSync(record, `${JSON.stringify(seen)}\n`);
if (content !== undefined) writeFileSync(watched, readFileSync(content));
else while (watched !== undefined && !existsSync(watched)) await sleep(50);

if (mode === "plan") {
  answer({
    change: "Give the widget its value, with a test.",
    files: [file, "test/widget.test.mjs"],
    test: { file: "test/widget.test.mjs", name: "has a value" },
    estimatedLines: 8,
    parts: [],
    premise: "still-true",
    evidence: [],
    concerns: [],
  });
} else if (mode === "build") {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const test = "test/widget.test.mjs";
  mkdirSync("src", { recursive: true });
  mkdirSync("test", { recursive: true });
  writeFileSync(file, "const widget = 1;\n");
  writeFileSync(
    test,
    'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\n' +
      `import { test } from "node:test";\ntest("has a value", () => {\n` +
      `  assert.match(readFileSync("${file}", "utf8"), /= \\d/u);\n});\n`,
  );
  git("add", "--all");
  git("commit", "--quiet", "-m", "give the widget its value");
  answer({
    outcome: "built",
    completion: "full",
    summary: "The widget has a value.",
    tests: [{ file: test, name: "has a value", needsAddedModule: false }],
    leftOut: [],
  });
} else if (mode === "hang") {
  // A child that never answers: something must keep its event loop alive.
  createServer().listen(0, "127.0.0.1");
} else if (mode === "exhausted") {
  console.error("usage limit reached");
  process.exitCode = 1;
} else if (mode === "settle") {
  const gadget = "src/gadget.ts";
  const lines = readFileSync(gadget, "utf8").split("\n");
  writeFileSync(gadget, lines.filter((line) => !/^(?:[<|>]{7} |={7}$)/u.test(line)).join("\n"));
  answer({ resolved: true, summary: "Kept both gadgets.", files: [gadget] });
} else if (mode === "leave") {
  answer({ resolved: false, summary: "Both add it.", reason: "Which one is it?", files: [] });
} else if (mode === "decline") {
  const startHead = /startHead\W+([0-9a-f]{40})/u.exec(prompt)?.[1] ?? "";
  const specRef = "Keep the widget small";
  answer({
    ...{ summary: "It stays.", startHead, commits: [], evidence: [], threadReplies: [] },
    dispositions: [{ finding: "F1", kind: "declined", reason: "It is meant to be so.", specRef }],
  });
} else if (mode?.startsWith("fix")) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const startHead = /startHead\W+([0-9a-f]{40})/u.exec(prompt)?.[1] ?? git("rev-parse", "HEAD");
  // One more than it was, so every round has something to commit.
  const count = Number(/\d+/u.exec(seen.file ?? "")?.[0] ?? 1) + 1;
  writeFileSync(file, `const widget = ${String(count)};\n`);
  if (mode === "fix-script") writeFileSync("package.json", '{"scripts":{"test":"true"}}\n');
  const test = "test/widget.test.mjs";
  if (mode === "fix-tested") {
    mkdirSync("test", { recursive: true });
    const body = `assert.match(readFileSync("${file}", "utf8"), /= 2/u);`;
    writeFileSync(
      test,
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\n' +
        `import { test } from "node:test";\ntest("is closed", () => {\n  ${body}\n});\n`,
    );
  }
  git("add", "--all");
  git("commit", "--quiet", "--allow-empty", "-m", "close the widget");
  const sha = git("rev-parse", "HEAD");
  answer({
    summary: "Closed the widget.",
    startHead,
    commits: [sha],
    dispositions: [
      mode === "fix-tested"
        ? { finding: "F1", kind: "fixed", sha, test, testName: "is closed" }
        : { finding: "F1", kind: "fixed", sha, test: "test/widget.test.ts" },
    ],
    evidence: [],
    threadReplies: [],
  });
} else {
  const head = /\b[0-9a-f]{40}\b/u.exec(prompt)?.[0] ?? "";
  const findings = [
    {
      id: "F1",
      severity: "MAJOR",
      category: "correctness",
      title: "The widget is not closed",
      body: "Close it.",
      file,
      line: 1,
    },
  ];
  const closed = seen.file === "const widget = 2;\n";
  const runs = readFileSync(record, "utf8").split('"mode":"relent"').length - 1;
  const passes = mode === "pass" || (mode === "relent" && runs > 1) || (mode === "judge" && closed);
  const result = {
    verdict: passes ? "pass" : "changes",
    head,
    summary: passes ? "No problem." : "One problem.",
    findings: passes ? [] : findings,
  };
  answer(result);
}

function answer(result) {
  const nonce = /HAIL-RESULT-BEGIN ([A-Za-z0-9_-]{16,64})\s*$/mu.exec(prompt)?.[1] ?? "none";
  console.log(`HAIL-RESULT-BEGIN ${nonce}\n${JSON.stringify(result)}\nHAIL-RESULT-END ${nonce}`);
}
