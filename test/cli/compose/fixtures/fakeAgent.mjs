// A stand-in for an agent CLI, run as a real child process by agentStep.dbtest.ts.
// It calls no model. It reads the prompt from stdin, records what it could see
// in a file, and answers in the result protocol.
//
//   node fakeAgent.mjs <mode> <record file>
//
// Modes: `review` answers with one finding; `pass` with none; `exhausted` reports a used-up
// allowance; `hang` prints nothing until it is killed.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
} else {
  const nonce = /HAIL-RESULT-BEGIN ([A-Za-z0-9_-]{16,64})\s*$/mu.exec(prompt)?.[1] ?? "none";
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
  const passes = mode === "pass";
  const result = {
    verdict: passes ? "pass" : "changes",
    head,
    summary: passes ? "No problem." : "One problem.",
    findings: passes ? [] : findings,
  };
  console.log(`HAIL-RESULT-BEGIN ${nonce}\n${JSON.stringify(result)}\nHAIL-RESULT-END ${nonce}`);
}
