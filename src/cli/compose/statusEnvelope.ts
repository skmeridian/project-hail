import { createHash } from "node:crypto";

import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import type { SeenRepos } from "../../core/issueStatusRead.js";
import { readStatuses } from "../../core/statusRead.js";
import type { StatusList } from "../../core/statusRead.js";
import { snapshotOf } from "../../core/statusSnapshot.js";
import { PAUSED_PROGRAMS, readStatusHealth } from "../../core/statusHealth.js";
import type { PausedProgram } from "../../core/statusHealth.js";
import type { Envelope } from "../../web/wire.js";
import { STATUS_EFFECTS, statusWords } from "./status.js";

/** Readers and repository filters that can be used to build a status envelope. */
export type StatusReaders = readonly {
  readonly accounts: readonly string[];
  readonly repos: "all" | readonly string[];
}[];

function reposFor(config: HailConfig, wanted: "all" | readonly string[]): SeenRepos {
  const names = wanted === "all" ? null : new Set(wanted.map((name) => name.toLowerCase()));
  return {
    defaultForge: config.default_forge,
    list: Object.entries(config.repos)
      .filter(([slug, { enabled }]) => enabled && (names === null || names.has(slug.toLowerCase())))
      .map(([slug, { forge }]) => ({ forge, slug })),
  };
}

/** The program behind each agent, by its id and by the hash of it that the reading account sees. */
function programsOf({ agents }: HailConfig): Map<string, PausedProgram> {
  return new Map(
    Object.entries(agents).flatMap(([id, agent]) => {
      const adapter = agent.type === "cli" ? agent.adapter : undefined;
      const program = PAUSED_PROGRAMS.find((name) => name === adapter) ?? "other";
      return [id, createHash("md5").update(id).digest("hex")].map((key) => [key, program] as const);
    }),
  );
}

/** Reads configured views in one database pass and maps them to the site's checked wire format. */
export async function readStatusViews(
  db: Db,
  config: HailConfig,
  readers: StatusReaders,
  everySeconds: number,
): Promise<{
  readonly lists: readonly StatusList[];
  readonly envelopeWith: (most: number, runMost?: number) => Envelope;
}> {
  await db.query("SET statement_timeout = 10000");
  await db.query("SET transaction_timeout = 30000");
  const { words, issueWords } = statusWords(config);
  const lists = await readStatuses(
    db,
    readers.map(({ repos }) => ({ repos: reposFor(config, repos) })),
    STATUS_EFFECTS,
    words,
    issueWords,
    (tx) => readStatusHealth(tx, programsOf(config)),
  );
  const views = readers.flatMap(({ accounts }, index) => {
    const list = lists[index];
    return list === undefined ? [] : [{ readers: accounts, list }];
  });
  const readAt = new Date(Math.min(...views.map(({ list }) => list.readAt.getTime())));
  const envelopeWith = (most: number, runMost = 10): Envelope => ({
    schema: 1,
    readAt,
    everySeconds,
    views: views.map(({ readers: accounts, list }) => ({
      readers: accounts,
      snapshot: snapshotOf(list, { everySeconds, most, runMost }),
    })),
  });
  return { lists, envelopeWith };
}
