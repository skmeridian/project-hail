import type { ConfigFiles } from "../../src/config/load.js";
import type { Clock } from "../../src/core/types.js";
import { parseAppPrivateKey } from "../../src/forge/github/auth.js";
import { formatVerifyTable, verifyGitHubReads } from "../../src/forge/github/verify.js";
import type { VerifiableHost, VerifyRow } from "../../src/forge/github/verify.js";
import type { FetchFn } from "../../src/forge/transport.js";
import { isHostError } from "../../src/forge/types.js";
import { createFetchGate } from "./fetchGate.js";
import { buildHost } from "./host.js";
import { readInventory } from "./inventory.js";
import { KEY_FILE_VARIABLE, MARKER_PATH, markerText, readRequest, refusals } from "./safety.js";
import type { Inventory } from "./safety.js";

/** The tool's ways to the outside. */
export interface LiveCheckIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly files: ConfigFiles;
  /** Whether others than the user could read or replace a file; null where the system cannot say (Windows). */
  readonly sharedFile: (file: string) => Promise<boolean | null>;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  readonly write: (line: string) => void;
}

/** The exit codes: everything passed, something failed, or nothing was checked. */
export const EXIT = { ok: 0, failed: 1, refused: 2 } as const;

/** An error without its text, which may quote an address or an answer. */
const kindOf = (error: unknown): string =>
  isHostError(error) ? error.kind : error instanceof Error ? error.name : "error";

/** A row as it may be shown: of a failure only its kind, for the same reason. */
const shown = (row: VerifyRow): VerifyRow =>
  row.result === "fail" ? { ...row, detail: row.detail.split(":", 1)[0] ?? "" } : row;

/**
 * The live check. In this part it only reads.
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
  if (request.mode !== "read") return refuse("this version can only read");
  let key: string;
  try {
    if ((await io.sharedFile(request.keyFile)) === true) {
      return refuse(
        `the file that ${KEY_FILE_VARIABLE} names must belong to you alone: your own file, mode 600`,
      );
    }
    key = await io.files.readText(request.keyFile);
  } catch {
    return refuse(`the file that ${KEY_FILE_VARIABLE} names cannot be read`);
  }
  const gate = createFetchGate(io.fetch, request.slug);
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

  // The adapter is GitHub's; the guard leaves out what the shared contract does not name.
  const rows = (await verifyGitHubReads(live.host as VerifiableHost, live.repo)).map(shown);
  io.write(formatVerifyTable(rows));
  const count = (result: VerifyRow["result"]): string =>
    String(rows.filter((row) => row.result === result).length);
  io.write(`\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped`);
  io.write("Nothing was written.");
  for (const line of gate.refused) io.write(`refused before it was sent: ${line}`);
  return count("fail") === "0" && gate.refused.length === 0 ? EXIT.ok : EXIT.failed;
}
