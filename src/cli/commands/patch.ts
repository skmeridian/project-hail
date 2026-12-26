import path from "node:path";

import { isSettledConflict, listPreservedWork, readPreservedWork } from "../../core/artifacts.js";
import type { PreservedWorkEntry } from "../../core/artifacts.js";
import { looselyTyped } from "../../core/breakerClear.js";
import { EMPTY_ALLOW_LIST } from "../../security/allowList.js";
import { describeFinding, scanDiff } from "../../security/scan.js";
import { quoteArg } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, withDb } from "./breaker.js";
import { ENV_DATABASE_URL, describeFailure } from "./migrate.js";

/** Most patches one list shows. */
export const PATCH_LIST_LIMIT = 100;

/** Most findings of the secret scan that an export names. */
const FINDINGS_SHOWN = 20;

/** Text from the database, made safe for a terminal. */
const plain = (text: string): string => text.replace(/\p{Cc}/gu, "?");

/** The form of the ids the host gives. The file name is made from it, so nothing else is accepted. */
const PATCH_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u;

function line(entry: PreservedWorkEntry): string {
  return [
    plain(entry.id),
    plain(entry.threadKey),
    entry.createdAt.toISOString(),
    `${String(entry.bytes)} bytes`,
    `base ${plain(entry.baseSha)}`,
    ...(isSettledConflict(entry) ? ["settled conflict"] : []),
  ].join("  ");
}

/**
 * What the secret scan of a push says about the patch. No configuration is
 * read, so no allowance applies and files that only the configuration forbids
 * are not named. A finding holds no matched text.
 */
export function scanLines(patch: Uint8Array): string[] {
  const { findings, incomplete } = scanDiff(new TextDecoder().decode(patch), EMPTY_ALLOW_LIST);
  const lines = findings
    .slice(0, FINDINGS_SHOWN)
    .map((one) => `    ${plain(describeFinding(one))}`);
  if (findings.length > FINDINGS_SHOWN) {
    lines.push(`    and ${String(findings.length - FINDINGS_SHOWN)} more`);
  }
  if (findings.length > 0) {
    lines.unshift(`  WARNING: possible secrets in the lines it adds (${String(findings.length)}):`);
  }
  if (incomplete === true) {
    lines.push("  WARNING: not all of it could be scanned for secrets.");
  } else if (findings.length === 0) {
    lines.push("  The secret scan found nothing in the lines it adds.");
  }
  return lines;
}

/** `hail patch list`: the stored patches of runs that ended without a push, and of settled conflicts, newest first. Changes nothing. */
export const patchListCommand: Command = {
  path: ["patch", "list"],
  summary: `List the stored work of runs that ended without a push (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [
    {
      name: "thread",
      kind: "value",
      placeholder: "<key>",
      help: "Only this pull request, such as octo-org/widgets#7",
    },
    SCHEMA,
  ],
  run: (context, args) =>
    withDb(context, args, "patch list", async (db) => {
      const thread = args.flags["thread"];
      const found = await listPreservedWork(
        looselyTyped(db),
        typeof thread === "string" ? thread : null,
        PATCH_LIST_LIMIT + 1,
      );
      if (found.length === 0) context.stdout("no patch is stored\n");
      for (const entry of found.slice(0, PATCH_LIST_LIMIT)) context.stdout(`${line(entry)}\n`);
      if (found.length > PATCH_LIST_LIMIT) {
        context.stdout(
          `only the newest ${String(PATCH_LIST_LIMIT)} are shown; narrow it with --thread\n`,
        );
      }
      return EXIT_OK;
    }),
};

/**
 * `hail patch export <id>`: writes one stored patch to a new file.
 *
 * Exit codes: 0 when the file was written; 1 when there is no such patch, its
 * bytes are damaged, the file exists or cannot be written, or the database
 * failed; 2 when the id is not one.
 *
 * Invariants:
 * - It applies nothing and hands the patch to no agent. The database is only read.
 * - The file name is made from the id alone. An existing file is never touched.
 * - A patch whose digest does not match is not written.
 * - The output says what the secret scan found, or that it could not see all. A
 *   finding does not stop the export: it is for a person to judge.
 */
export const patchExportCommand: Command = {
  path: ["patch", "export"],
  summary: `Write one stored patch to a new file; applies nothing (reads ${ENV_DATABASE_URL})`,
  positionals: [{ name: "id", required: true, help: "The id, as `hail patch list` prints it" }],
  flags: [
    {
      name: "dir",
      kind: "value",
      placeholder: "<directory>",
      help: "An existing directory for hail-patch-<id>.patch. Omitted: the current one",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const id = args.positionals["id"] ?? "";
    if (!PATCH_ID.test(id)) {
      context.stderr(`hail: ${quoteArg(id)} is not the id of a patch; see \`hail patch list\`\n`);
      return EXIT_USAGE;
    }
    return withDb(context, args, "patch export", async (db) => {
      const found = await readPreservedWork(looselyTyped(db), id);
      if (found === null) {
        context.stderr(`hail: no patch ${id} is stored; see \`hail patch list\`\n`);
        return EXIT_FAILURE;
      }
      const { entry, patch } = found;
      if (patch === null) {
        context.stderr(
          `hail: patch ${id} is damaged (its digest does not match) and was not written\n`,
        );
        return EXIT_FAILURE;
      }
      const dir = args.flags["dir"];
      const target = path.join(typeof dir === "string" ? dir : ".", `hail-patch-${id}.patch`);
      try {
        if (!(await context.createFile(target, patch))) {
          context.stderr(`hail: ${target} exists already and was not changed\n`);
          return EXIT_FAILURE;
        }
      } catch (error) {
        context.stderr(`hail: ${target} could not be written (${describeFailure(error)})\n`);
        return EXIT_FAILURE;
      }
      context.stdout(
        [
          `wrote ${target}`,
          `  pull request ${plain(entry.threadKey)}, made on commit ${plain(entry.baseSha)}`,
          ...scanLines(patch),
          isSettledConflict(entry)
            ? "  How an agent settled a conflict with the base branch, compared with git's own merge and its conflict markers. Nobody has reviewed it. It is to read: it applies to no commit."
            : "  An agent wrote it and nobody has reviewed it. Read it before you apply it.",
          "",
        ].join("\n"),
      );
      return EXIT_OK;
    });
  },
};
