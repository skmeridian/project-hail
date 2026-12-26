import { repoIdOfLease } from "../../core/ownership.js";
import { agreementName, confirmRepoId, listRepoAgreements } from "../../core/repoAgreements.js";
import { quoteArg } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, actorOf, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

/** Text from the database, made safe for a terminal. */
const plain = (text: string): string => text.replace(/\p{Cc}/gu, "?");

/** A lease key as a person reads it. */
function described(leaseKey: string): string {
  const id = repoIdOfLease(leaseKey);
  if (id === "") return "an id that cannot be read";
  return plain(`id ${id} at ${leaseKey.slice(0, -`#id:${id}`.length)}`);
}

/**
 * `hail repo list`: which repository each configured name is served as, and
 * which names are held because another repository has them now. Changes nothing.
 */
export const repoListCommand: Command = {
  path: ["repo", "list"],
  summary: `List the repositories Hail knows and those it holds (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [SCHEMA],
  run: (context, args) =>
    withDb(context, args, "repo list", async (db) => {
      const known = await listRepoAgreements(db);
      if (known.length === 0) context.stdout("no worker has read a repository yet\n");
      for (const { name, agreed, seen } of known) {
        context.stdout(`${plain(name)}  ${described(agreed)}\n`);
        if (seen === null) continue;
        context.stdout(
          `  HELD: the name now belongs to another repository, ${described(seen)}. ` +
            "Hail does nothing there.\n" +
            `  To serve it: hail repo confirm ${plain(name)} ${plain(repoIdOfLease(seen))}\n`,
        );
      }
      return EXIT_OK;
    }),
};

/**
 * `hail repo confirm <repository> <id>`: agrees that a name stands for
 * another repository from now on.
 *
 * Exit codes: 0 when it was confirmed, 1 when nothing is held there, the id
 * is not the one that was seen, or the database failed, 2 when the
 * repository is not written as `<forge>:<name>` or nobody is named.
 *
 * Invariant: who confirmed it is stored in the audit table and not printed.
 */
export const repoConfirmCommand: Command = {
  path: ["repo", "confirm"],
  summary: `Serve the other repository that has a held name now (reads ${ENV_DATABASE_URL})`,
  positionals: [
    {
      name: "repository",
      required: true,
      help: "<forge>:<name>, as `hail repo list` prints it",
    },
    { name: "id", required: true, help: "The id of the repository to serve, from the same list" },
  ],
  flags: [
    {
      name: "by",
      kind: "value",
      placeholder: "<name>",
      help: "Who confirms it, for the audit table. Omitted: the operating system's user name",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const text = args.positionals["repository"] ?? "";
    const colon = text.indexOf(":");
    if (colon < 1) {
      context.stderr(`hail: ${quoteArg(text)} is not a repository; use <forge>:<name>\n`);
      return EXIT_USAGE;
    }
    const name = agreementName({ forgeId: text.slice(0, colon), slug: text.slice(colon + 1) });
    const actor = actorOf(context, args.flags["by"]);
    if (actor === null) {
      context.stderr("hail: say who confirms it with --by <name>\n");
      return EXIT_USAGE;
    }
    return withDb(context, args, "repo confirm", async (db) => {
      const id = args.positionals["id"] ?? "";
      const result = await confirmRepoId(db, name, id, actor);
      if (result === "confirmed") {
        context.stdout(
          `confirmed: ${plain(name)} is now the repository with id ${plain(id)}. ` +
            "A running worker takes it up at its next lease renewal\n",
        );
        return EXIT_OK;
      }
      const why =
        result === "not-held"
          ? `nothing is held at ${quoteArg(text)}`
          : `${quoteArg(id)} is not the id that was last seen there`;
      context.stderr(`hail: ${why}; see \`hail repo list\`\n`);
      return EXIT_FAILURE;
    });
  },
};
