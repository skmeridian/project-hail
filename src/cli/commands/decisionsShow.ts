import { listShadowDecisions } from "../../core/shadowDecisionList.js";
import { readShadowPatch } from "../../core/shadowCommits.js";
import { findThreads, readStories } from "../../pipeline/stores/shadowStory.js";
import { quoteArg } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../commands.js";
import { lastFix, NO_PATCH, olderFix, storyText } from "../shadowStoryText.js";
import { storyJson } from "../shadowStoryJson.js";
import { safeJson, visible } from "../untrustedText.js";
import { SCHEMA, withDb } from "./breaker.js";
import { describeFailure, ENV_DATABASE_URL } from "./migrate.js";
import { scanLines } from "./patch.js";

/** Reads `owner/name#7`, `#7` or `7`; null for anything else. Pure. */
export function pullRequestOf(text: string): { repo: string | null; number: number } | null {
  const [, repo, number] = /^(?:([^\s#]+\/[^\s#]+)?#)?([1-9]\d{0,8})$/u.exec(text) ?? [];
  return number === undefined ? null : { repo: repo ?? null, number: Number(number) };
}

/**
 * `hail decisions show <pull request>`: everything Hail did about it in shadow
 * mode, for a person who compares it with their own work: the decision in
 * plain words, each review with its findings, each fix with its files, and
 * the comments Hail would have posted. `--fix` writes the fix to a file, and
 * `--json` prints the same for a script (`storyJson`).
 *
 * Exit codes: 0 when it was shown or written; 1 when Hail knows nothing about
 * the pull request or has no such patch, the file exists or cannot be
 * written, or the database failed; 2 for a wrong argument.
 *
 * Invariants:
 * - It reads the database only: no code host, no model, and nothing changes.
 * - Text of an agent and of people stands in lines of its own, marked, with
 *   every invisible character shown as a code (`quoted`). In JSON it is only
 *   ever a value, and such characters are escaped.
 * - `--fix` applies nothing, touches no existing file and follows no link. It
 *   says first what the secret scan found, and that nobody has reviewed it.
 */
export const decisionsShowCommand: Command = {
  path: ["decisions", "show"],
  summary: `Show what Hail found, fixed and would have posted in shadow mode (reads ${ENV_DATABASE_URL})`,
  positionals: [
    {
      ...{ name: "pull request", required: true },
      help: "Such as octo-org/widgets#7, or 7 when one repository has it",
    },
  ],
  flags: [
    {
      ...{ name: "fix", kind: "value", placeholder: "<file>" },
      help: "Write the stored fix to this new file as a patch; applies nothing",
    },
    { name: "all", kind: "boolean", help: "Also show the earlier commits of the pull request" },
    {
      name: "json",
      kind: "boolean",
      help: "Print all of it, with every commit, as one JSON document",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const text = args.positionals["pull request"] ?? "";
    const of = pullRequestOf(text);
    if (of === null) {
      context.stderr(`hail: ${quoteArg(text)} is no pull request; write owner/name#7\n`);
      return EXIT_USAGE;
    }
    const target = args.flags["fix"];
    if (target === "") {
      context.stderr("hail: --fix takes the name of a new file\n");
      return EXIT_USAGE;
    }
    const json = args.flags["json"] === true;
    if (json && target !== undefined) {
      context.stderr("hail: --json does not contain the patch; use --fix without it\n");
      return EXIT_USAGE;
    }
    return withDb(context, args, "decisions show", async (db) => {
      const refuse = (why: string): number => {
        context.stderr(`hail: ${why}\n`);
        return EXIT_FAILURE;
      };
      const found = await findThreads(db, of);
      const [thread] = found;
      if (thread === undefined) {
        return refuse(
          `Hail has never worked on ${quoteArg(text)}. While Hail is running, give the pull request the opt-in label; \`hail decisions\` lists the ones it knows.`,
        );
      }
      if (found.length > 1) {
        const names = found.map((one) => visible(one.threadKey));
        return refuse(`several pull requests have this number: ${names.join(", ")}`);
      }
      const { threadKey } = thread;
      const { entries } = await listShadowDecisions(db, {
        ...{ threadKey, since: new Date(0), now: new Date(), limit: 1 },
      });
      const [entry] = entries;
      if (entry === undefined) {
        return refuse(
          `Hail has not worked on ${quoteArg(text)} in shadow mode. Set \`mode: shadow\` for the repository, and give the pull request the opt-in label while Hail is running.`,
        );
      }
      const stories = await readStories(db, threadKey, entry.currentHead);
      if (json) {
        context.stdout(`${safeJson(storyJson(entry, stories))}\n`);
        return EXIT_OK;
      }
      if (typeof target !== "string") {
        context.stdout(storyText(entry, stories, args.flags["all"] === true));
        return EXIT_OK;
      }
      const [story] = stories;
      const commit = story === undefined ? null : (lastFix(story)?.commit ?? null);
      if (commit === null) return refuse("there is no stored fix for this pull request");
      const stored = await readShadowPatch(db, threadKey, commit);
      if (stored.kind !== "patch") {
        return refuse(`the fix ${commit.slice(0, 12)} was not written. ${NO_PATCH[stored.kind]}`);
      }
      const older = olderFix(stored.remoteSha, entry.currentHead);
      if (older !== null) context.stdout(`  WARNING: ${older}\n`);
      context.stdout(`${scanLines(stored.patch).map(visible).join("\n")}\n`);
      try {
        if (!(await context.createFile(target, stored.patch))) {
          return refuse(`${quoteArg(target)} exists already and was not changed`);
        }
      } catch (error) {
        return refuse(`${quoteArg(target)} could not be written (${describeFailure(error)})`);
      }
      context.stdout(
        [
          `wrote ${visible(target)}`,
          `  Everything Hail fixed on top of commit ${stored.remoteSha}${older === null ? ", the current one of the pull request" : ""}.`,
          "  An agent wrote it and nobody has reviewed it. Read it before you apply it.",
          "",
        ].join("\n"),
      );
      return EXIT_OK;
    });
  },
};
