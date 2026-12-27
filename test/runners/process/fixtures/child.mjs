// A tiny child process for the process-host tests. The first argument picks a behaviour.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setInterval, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode = "echo", ...rest] = process.argv.slice(2);
const stayAlive = () => setInterval(() => undefined, 1000);
const print = (line) => process.stdout.write(`${line}\n`);

/** Starts another copy of this script that just stays alive, and reports its pid. */
function startGrandchild(detached, cwd = process.cwd()) {
  const grandchild = spawn(process.execPath, [self, "sleep"], {
    cwd,
    detached,
    stdio: "ignore",
    windowsHide: true,
  });
  if (detached) grandchild.unref();
  print(`grandchild:${String(grandchild.pid)}`);
}

switch (mode) {
  case "echo": {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (stdin += chunk));
    process.stdin.on("end", () => {
      print(JSON.stringify({ args: rest, stdin, env: process.env, cwd: process.cwd() }));
    });
    break;
  }
  case "agent": {
    // A pretend agent: answers through the result file and reports the environment it was given.
    let prompt = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (prompt += chunk));
    process.stdin.on("end", () => {
      // One line per variable: a transcript line is clipped at a fixed length,
      // and a whole environment on one line is longer than that on some hosts.
      for (const [name, value] of Object.entries(process.env)) {
        print(`ENV ${JSON.stringify([name, value])}`);
      }
      writeFileSync(process.env.HAIL_RESULT_FILE, `answer to: ${prompt}`);
      print("SAY result written");
    });
    break;
  }
  case "git": {
    // A pretend agent that uses git: runs the commands it was given (a JSON list of
    // `{ args, input? }`) and answers with each exit code and what each printed.
    const commands = JSON.parse(rest[0] ?? "[]");
    const results = commands.map(({ args, input }) => {
      const done = spawnSync("git", args, {
        encoding: "utf8",
        windowsHide: true,
        ...(input === undefined ? {} : { input }),
      });
      print(
        `GIT ${args.join(" ")} exit=${String(done.status)} ${JSON.stringify(done.stderr ?? "")}`,
      );
      return { exit: done.status, out: (done.stdout ?? "").trim() };
    });
    writeFileSync(process.env.HAIL_RESULT_FILE, JSON.stringify(results));
    print("SAY result written");
    break;
  }
  case "sleep":
    print("ready");
    stayAlive();
    break;
  case "tree":
    startGrandchild(false);
    stayAlive();
    break;
  case "detached":
    startGrandchild(true);
    stayAlive();
    break;
  case "deep": {
    // root -> middle -> leaf, all detached; the middle exits at once, so nothing links the leaf to the root.
    const middle = spawn(process.execPath, [self, "middle"], {
      detached: true,
      stdio: ["ignore", "inherit", "ignore"],
      windowsHide: true,
    });
    middle.unref();
    print(`middle:${String(middle.pid)}`);
    stayAlive();
    break;
  }
  case "middle":
    startGrandchild(true);
    setTimeout(() => process.exit(0), 100);
    break;
  case "orphan":
    // The root exits by itself and leaves a grandchild behind.
    startGrandchild(rest[0] === "detached", rest[1]);
    setTimeout(() => process.exit(0), 100);
    break;
  case "final":
    print(["FINAL", ...rest].join(" "));
    stayAlive();
    break;
  case "chatty":
    setInterval(() => print("tick"), 20);
    break;
  case "flood": {
    const line = "x".repeat(1023);
    const out = rest[1] === "stderr" ? process.stderr : process.stdout;
    for (let i = 0; i < Number(rest[0] ?? 64); i += 1) out.write(`${line}\n`);
    print("end");
    break;
  }
  case "crlf":
    process.stdout.write("one\r\ntwo\r");
    setTimeout(() => {
      process.stdout.write("\nthree");
      process.stderr.write("warn\r\n");
      process.exitCode = 3;
    }, 50);
    break;
  case "claim":
    // Pretends to be the host's job launcher, with whatever it can find in its environment.
    process.stderr.write(`hail-job: unavailable ${process.env["HAIL_JOB_NONCE"] ?? ""}\n`);
    process.stderr.write("hail-job: unavailable\n");
    print("claimed");
    break;
  case "stubborn":
    // Ignores the polite signal, so only a forced kill ends it.
    process.on("SIGTERM", () => undefined);
    print("ready");
    stayAlive();
    break;
  default:
    process.exitCode = 64;
}
