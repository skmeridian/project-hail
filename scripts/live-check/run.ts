import type { ConfigFiles } from "../../src/config/load.js";
import type { Clock } from "../../src/core/types.js";
import { parseAppPrivateKey } from "../../src/forge/github/auth.js";
import { formatVerifyTable, verifyGitHubReads } from "../../src/forge/github/verify.js";
import type { VerifiableHost, VerifyRow } from "../../src/forge/github/verify.js";
import type { FetchFn } from "../../src/forge/transport.js";
import { GitRunner } from "../../src/workspace/git.js";
import type { Exec } from "../../src/workspace/exec.js";
import { createWritePacer } from "../../src/forge/github/pacing.js";
import { createAnswerLoser } from "./answerLoser.js";
import type { AnswerLoser } from "./answerLoser.js";
import { createBench } from "./bench.js";
import { cleanUp, describeCleanup, kindOf } from "./cleanup.js";
import { STEPS, compare, formatTable, runSteps } from "./compare.js";
import { fakeRun } from "./fakeRun.js";
import { createFetchGate } from "./fetchGate.js";
import type { FetchGate } from "./fetchGate.js";
import { createGitGate } from "./gitGate.js";
import { appIdentity, createGitSide } from "./gitSide.js";
import { buildHost } from "./host.js";
import type { LiveHost } from "./host.js";
import { readInventory } from "./inventory.js";
import { describeAuthors } from "./mergeSteps.js";
import {
  KEY_FILE_VARIABLE,
  MARKER_PATH,
  WRITE_VARIABLE,
  markerText,
  readRequest,
  refusals,
} from "./safety.js";
import type { Inventory, Request } from "./safety.js";
import { describeSetup } from "./setups.js";
import { PAUSE_MS } from "./steps.js";
import type { RunContext } from "./steps.js";

/** The tool's ways to the outside. */
export interface LiveCheckIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly files: ConfigFiles;
  /** Whether others than the user could read or replace a file; null where the system cannot say (Windows). */
  readonly sharedFile: (file: string) => Promise<boolean | null>;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  /** Starts git, and nothing else. */
  readonly exec: Exec;
  /** Makes an empty folder of the run's own for its checkouts. */
  readonly makeFolder: () => Promise<{ readonly path: string; remove(): Promise<void> }>;
  readonly write: (line: string) => void;
  /** Calls back when the user wants to stop (Ctrl-C). What was made is still cleaned up. */
  readonly onStop: (stop: () => void) => void;
}

/** The exit codes: everything passed, something failed, or nothing was checked. */
export const EXIT = { ok: 0, failed: 1, refused: 2 } as const;

/** A row as it may be shown: of a failure only its kind, as its text may quote an answer. */
const shown = (row: VerifyRow): VerifyRow =>
  row.result === "fail" ? { ...row, detail: row.detail.split(":", 1)[0] ?? "" } : row;

/** Runs every step on the code host and on the fake, and prints the table. Resolves true when all is as expected. */
async function tryWrites(
  io: LiveCheckIo,
  gate: FetchGate,
  { host, repo }: LiveHost,
  { defaultBranch, ...context }: RunContext & { readonly defaultBranch: string },
  stopped: () => boolean,
): Promise<boolean> {
  const folder = await io.makeFolder();
  let good: boolean;
  try {
    const scope = { slug: repo.slug, run: context.run, defaultBranch, folder: folder.path };
    const gitGate = createGitGate(io.exec, { ...scope, writing: () => gate.writing() });
    let all: RunContext = context;
    try {
      const { login } = await host.identity.whoami("bot", repo);
      const git = await createGitSide({
        ...{ host, repo, folder: folder.path, clock: io.clock },
        git: new GitRunner({ exec: gitGate, hostEnv: io.env }),
        identity: appIdentity(Number(context.selfId), login),
      });
      all = { ...context, git };
    } catch (error) {
      io.write(`Nothing is pushed, as it could not be prepared (${kindOf(error)})`);
    }
    const steps =
      context.issueReadNumber === undefined
        ? STEPS.filter(({ what }) => what !== "read an issue and comment editors by node id")
        : STEPS;
    const real = await runSteps(steps, all, stopped);
    const rows = compare(steps, real, await runSteps(steps, fakeRun()));
    io.write(formatTable(rows));
    for (const line of [...(await describeAuthors(all)), ...all.notes]) io.write(line);
    for (const line of gitGate.refused) io.write(`refused before it was started: ${line}`);
    good = rows.every(({ verdict }) => verdict === "as expected") && gitGate.refused.length === 0;
  } finally {
    try {
      await folder.remove();
    } catch {
      io.write("A temporary folder of this run, hail-live-check-*, could not be removed.");
      good = false;
    }
  }
  return good;
}

/** Tries the writes unless only a cleanup was asked for, and cleans up whatever happened. */
async function writeAndClean(
  io: LiveCheckIo,
  { mode, appId }: Request,
  { gate, answers }: { readonly gate: FetchGate; readonly answers: AnswerLoser },
  live: LiveHost,
  { defaultBranch, selfId }: Inventory,
): Promise<boolean> {
  const { api, repo, host } = live;
  const pacer = createWritePacer({ clock: io.clock });
  let stopped = false;
  io.onStop(() => {
    stopped = true;
    io.write("Stopping. What was made is cleaned up first; please wait.");
  });
  let good = true;
  const run = `r${io.clock.now().getTime().toString(36)}`;
  gate.openWrites();
  try {
    if (mode === "write") {
      const issueReadNumber = positiveIssueNumber(io.env["HAIL_LIVE_CHECK_ISSUE_NUMBER"]);
      const context = {
        ...{ host, repo, bench: createBench(api, repo, defaultBranch, pacer, answers) },
        ...{ selfId: String(selfId), hostCommits: new Map<string, string>(), notes: [] },
        ...{ run, defaultBranch, pause: () => io.clock.sleep(PAUSE_MS) },
        ...(issueReadNumber === undefined ? {} : { issueReadNumber }),
      };
      good = await tryWrites(io, gate, live, context, () => stopped);
    }
  } finally {
    const queue = host.mergeQueue;
    const leaveQueue =
      queue === undefined
        ? undefined
        : (number: number): Promise<void> => queue.dequeue({ repo, number });
    const cleaned = await cleanUp(
      api,
      repo,
      { appId, selfId, defaultBranch, run },
      pacer,
      leaveQueue,
    );
    for (const line of describeCleanup(cleaned)) io.write(line);
    good &&= cleaned.failed.length === 0;
  }
  return good;
}

function positiveIssueNumber(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9][0-9]{0,9}$/u.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= 2_147_483_647 ? number : undefined;
}

/**
 * The live check. It writes only when the request says so.
 *
 * Invariants:
 * - Nothing is contacted before the request is complete and names a test
 *   repository twice, and nothing is checked in a repository that holds
 *   anything the tool did not make.
 * - Every request passes the gate, which knows this one repository.
 * - The output holds names of settings, counts and kinds: no value of a
 *   setting, no account, no text from the code host.
 */
export async function runLiveCheck(io: LiveCheckIo): Promise<number> {
  const refuse = (...why: readonly string[]): number => {
    io.write("Nothing was checked:");
    for (const line of why) io.write(`- ${line}`);
    return EXIT.refused;
  };
  const request = readRequest(io.argv, io.env);
  if ("refused" in request) return refuse(request.refused);
  let key: string;
  try {
    const shared = await io.sharedFile(request.keyFile);
    if (shared === null) {
      io.write("Not checked on this system: whether the key file belongs to you alone.");
    }
    if (shared === true) {
      return refuse(
        `the file that ${KEY_FILE_VARIABLE} names must belong to you alone: your own file, mode 600`,
      );
    }
    key = await io.files.readText(request.keyFile);
  } catch {
    return refuse(`the file that ${KEY_FILE_VARIABLE} names cannot be read`);
  }
  // Behind the gate, so that what the gate refuses is never taken for lost.
  const answers = createAnswerLoser(io.fetch);
  const gate = createFetchGate(answers.fetch, request.slug);
  try {
    parseAppPrivateKey(key);
  } catch {
    return refuse(`the file that ${KEY_FILE_VARIABLE} names holds no private key of an App`);
  }
  const live = await buildHost(request, key, gate, io.clock);
  let found: Inventory;
  try {
    found = await readInventory(live.api, live.repo, (id) => {
      gate.pin(id);
    });
  } catch (error) {
    return refuse(`what the repository holds could not be read whole (${kindOf(error)})`);
  }
  const why = refusals(found, request);
  if (why.length > 0) {
    const marked = refuse(...why);
    if (found.marker === null) {
      io.write(`A person who made the repository for this commits ${MARKER_PATH} with this text:`);
      io.write(markerText(request.slug, found.id));
    }
    return marked;
  }

  io.write(`The code host names the App's own account: ${found.selfId === null ? "no" : "yes"}`);
  const named = found.items.filter(({ appId }) => appId !== null).length;
  const opened = `${String(named)} of ${String(found.items.length)}`;
  io.write(`Pull requests on which it names the App that opened them: ${opened}`);

  if (request.mode !== "clean") {
    const lines = await describeSetup(live.api, live.host, live.repo, found.selfId);
    for (const line of lines) io.write(line);
  }

  const ended = (good: boolean): number => {
    for (const line of gate.refused) io.write(`refused before it was sent: ${line}`);
    return good && gate.refused.length === 0 ? EXIT.ok : EXIT.failed;
  };
  if (request.mode === "write" && found.selfId === null) {
    // Without it the cleanup may be unable to prove what is the tool's own, and would leave it.
    return refuse("the code host does not name the App's own account");
  }
  if (request.mode !== "read") {
    return ended(await writeAndClean(io, request, { gate, answers }, live, found));
  }

  // The adapter is GitHub's; the guard leaves out what the shared contract does not name.
  const rows = (await verifyGitHubReads(live.host as VerifiableHost, live.repo)).map(shown);
  io.write(formatVerifyTable(rows));
  const count = (result: VerifyRow["result"]): string =>
    String(rows.filter((row) => row.result === result).length);
  io.write(`\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped`);
  io.write(`Nothing was written. With --write and ${WRITE_VARIABLE}=yes it would try:`);
  for (const { op, what } of STEPS) io.write(`- ${op}: ${what}`);
  return ended(count("fail") === "0");
}
