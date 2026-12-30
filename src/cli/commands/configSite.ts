import { loadConfig } from "../../config/load.js";
import { sourcesOf } from "../../config/siteSettings.js";
import type { SiteChange, SiteProblem } from "../../config/siteSettings.js";
import { readSiteTree, resetSiteTree } from "../../core/siteTree.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { changesOf, layer, openForSettings, readStoredChanges } from "../compose/siteConfig.js";
import { reportFailure, runtimeOf } from "./worker.js";

/** What came over the network, on one line and without anything a terminal would act on. */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
const shown = (value: unknown): string => plain(JSON.stringify(value));
const timeOf = (time: Date): string => `${time.toISOString().slice(0, 16)}Z`;

function changeLine({ repo, path, value, by, at, until }: SiteChange): string {
  const end = until === null ? "" : `, until ${timeOf(until)}`;
  const where = repo === null ? "all repositories" : plain(repo);
  return `  ${where}: ${plain(path)} = ${shown(value)} (account ${plain(by)}, ${timeOf(at)}${end})`;
}

const problemLine = ({ sentence, change }: SiteProblem): string =>
  change === undefined
    ? `  problem: ${sentence}`
    : `  problem: ${plain(change.repo ?? "all repositories")}: ${plain(change.path)}: ${sentence}`;

/** What people changed on the website, and what of it counts. */
export function describeChanges(
  raw: unknown,
  read: SiteTreeRead,
  now: Date,
): { readonly text: string; readonly ok: boolean } {
  const { state, problems } = layer(raw, read, now);
  if (read.state === "none") return { text: "website changes: none\n", ok: true };
  const changes = changesOf(read).filter(({ until }) => until === null || until > now);
  const heading = {
    off: "not used, because website.changes.enabled is not true",
    "file-only": "none",
    applied: `${String(changes.length)} in use`,
    refused: "NOT USED. No job that starts an agent is taken until this is corrected",
  }[state];
  const sources = sourcesOf(raw, changes, now);
  const notes = changes.flatMap((change) => {
    const about = sources.filter(({ path }) => path === change.path);
    const covers = about.some((one) => one.change === change && one.covers);
    const beaten = about.filter((one) => change.repo === null && one.beaten);
    return [
      changeLine(change),
      ...(covers ? ["    note: the file says something else here"] : []),
      ...beaten.map(({ repo }) => `    note: not for ${repo ?? ""}, the file sets it there`),
    ];
  });
  const hint =
    state === "refused"
      ? ["  Correct the file, or run hail config reset-website to take all changes away."]
      : [];
  const lines = [`website changes: ${heading}`, ...notes, ...problems.map(problemLine), ...hint];
  return { text: `${lines.join("\n")}\n`, ok: state !== "refused" };
}

/** `hail config check --stored`. */
export async function checkStored(
  context: CliContext,
  options: { readonly path?: string; readonly schema?: string },
): Promise<number> {
  try {
    const { raw } = await loadConfig({
      ...{ env: context.env, files: context.files },
      ...(options.path === undefined ? {} : { path: options.path }),
    });
    const read = await readStoredChanges(runtimeOf(context), options.schema);
    const { text, ok } = describeChanges(raw, read, context.clock.now());
    context.stdout(text);
    return ok ? EXIT_OK : EXIT_FAILURE;
  } catch (error) {
    return reportFailure(context, "config check", error);
  }
}

/** `hail config reset-website`: back to the file, for a person at the computer. */
export const configResetWebsiteCommand: Command = {
  path: ["config", "reset-website"],
  summary: "Take away every setting that was changed on the website",
  positionals: [],
  flags: [
    { name: "yes", kind: "boolean", help: "Do it. Without it the command only says what would go" },
    {
      name: "schema",
      kind: "value",
      placeholder: "<name>",
      help: "Postgres schema. Omitted: the role's default",
    },
  ],
  run: async (context, args) => {
    const schema = args.flags["schema"];
    try {
      const db = openForSettings(context, typeof schema === "string" ? schema : undefined);
      try {
        if (args.flags["yes"] !== true) {
          const read = await readSiteTree(db);
          const count = read.state === "unreadable" ? "all" : String(changesOf(read).length);
          context.stdout(
            `This would take away ${count} changes made on the website. Run it with --yes to do it.\n`,
          );
          return EXIT_FAILURE;
        }
        const { removed } = await resetSiteTree(db, "operator");
        context.stdout(
          `Took away ${removed === null ? "all" : String(removed)} changes made on the website. ` +
            "A running Hail service takes this up by itself within about 5 minutes. Restart a Hail process that is not a service.\n",
        );
        return EXIT_OK;
      } finally {
        await db.close().catch(() => undefined);
      }
    } catch (error) {
      return reportFailure(context, "config reset-website", error);
    }
  },
};
