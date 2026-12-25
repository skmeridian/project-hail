// A stand-in for an agent CLI, run as a real child process by agentStep.dbtest.ts.
// It calls no model. It reads the prompt from stdin, records what it could see
// in a file, and answers in the result protocol.
//
//   node fakeAgent.mjs <mode> <record file>
//
// Modes: `review` answers with one finding; `fix` closes the widget in a commit
// and says so; `fix-script` also edits what the test command runs; `exhausted` reports a used-up
// allowance; `hang` prints nothing until it is killed.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

const [mode, record] = process.argv.slice(2);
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

if (mode === "hang") {
  // A child that never answers: something must keep its event loop alive.
  createServer().listen(0, "127.0.0.1");
} else if (mode === "exhausted") {
  console.error("usage limit reached");
  process.exitCode = 1;
} else if (mode === "fix" || mode === "fix-script") {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const startHead = git("rev-parse", "HEAD");
  writeFileSync(file, "const widget = 2;\n");
  if (mode === "fix-script") writeFileSync("package.json", '{"scripts":{"test":"true"}}\n');
  git("add", "--all");
  git("commit", "--quiet", "-m", "close the widget");
  const sha = git("rev-parse", "HEAD");
  answer({
    summary: "Closed the widget.",
    startHead,
    commits: [sha],
    dispositions: [{ finding: "F1", kind: "fixed", sha, test: "test/widget.test.ts" }],
    evidence: [],
    threadReplies: [],
  });
} else {
  const head = /\b[0-9a-f]{40}\b/u.exec(prompt)?.[0] ?? "";
  const result = {
    verdict: "changes",
    head,
    summary: "One problem.",
    findings: [
      {
        id: "F1",
        severity: "MAJOR",
        category: "correctness",
        title: "The widget is not closed",
        body: "Close it.",
        file,
        line: 1,
      },
    ],
  };
  answer(result);
}

function answer(result) {
  const nonce = /HAIL-RESULT-BEGIN ([A-Za-z0-9_-]{16,64})\s*$/mu.exec(prompt)?.[1] ?? "none";
  console.log(`HAIL-RESULT-BEGIN ${nonce}\n${JSON.stringify(result)}\nHAIL-RESULT-END ${nonce}`);
}
