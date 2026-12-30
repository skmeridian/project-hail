/**
 * `hail doctor`: one read-only line per check. It writes nothing, calls no
 * model and prints no secret and no value of a setting that may hold one.
 */
import path from "node:path";

import { ConfigError } from "../../config/errors.js";
import { checkConfig } from "../../config/check.js";
import { ENV_INLINE, decodeInline, loadConfig } from "../../config/load.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db, SqlParam } from "../../core/db.js";
import { systemMemoryProbe } from "../../core/memoryProbe.js";
import { readSiteTree } from "../../core/siteTree.js";
import { schemaStatus } from "../../core/migrate.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import type { Queryable } from "../../core/resourcesPg.js";
import { readStatus } from "../../core/statusRead.js";
import { tryParseDuration } from "../../util/duration.js";
import { PgWorkerPresenceStore } from "../../core/workerPresence.js";
import { PgEventArrivalStore } from "../../core/eventArrivalStore.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT } from "../../pipeline/handlers/common.js";
import { FIX_PUSH_EFFECT } from "../../pipeline/handlers/fixPush.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { ON_REFUSED_EFFECT } from "../../pipeline/handlers/refusedOn.js";
import { MERGE_LINE_EFFECT } from "../../pipeline/ordering/line.js";
import { resolveCommand } from "../../runners/process/command.js";
import { createNodeProcessHost, nodeCommandFs } from "../../runners/process/nodeProcessHost.js";
import type { Logger } from "../../core/types.js";
import { fullerDisk } from "../../core/diskGate.js";
import { readDiskSpace } from "../../util/diskSpace.js";
import type { ParsedArgs } from "../args.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE } from "../commands.js";
import { CLEAN_EVERY_MS } from "../compose/cleanup.js";
import { shownAccess } from "../compose/forges.js";
import { bytes } from "../compose/host.js";
import { agentsInUse } from "../compose/machineCheck.js";
import { seatAgentIds } from "../../config/seats.js";
import { versionProbe } from "../compose/versionProbe.js";
import { composeRunners } from "../compose/runners.js";
import { composeSecrets } from "../compose/secrets.js";
import { servedRepos } from "../compose/startChecks.js";
import {
  EVENT_STALE_MS,
  backupNameTime,
  readBackupCopyRecord,
  doctorExit,
  formatDoctor,
  judgeStuck,
  grantsFromApp,
  grantsFromToken,
  needsOf,
  quotedVersion,
} from "../doctor.js";
import type {
  AgentFacts,
  BackupFacts,
  BackupCopyFacts,
  ForgeFacts,
  RepoAccess,
  SecretFacts,
  SpaceFacts,
  WorkFacts,
  QuickSettingsFacts,
} from "../doctor.js";
import { gatherDoctor } from "../doctorGather.js";
import type { DoctorPorts } from "../doctorGather.js";
import {
  janitorFromHostSigns,
  newestWorkerStoppedCleanly,
  readLastEvents,
  readPausedRoles,
  stuckEntriesOf,
} from "../doctorRead.js";
import { fileSecrets, inspectFile } from "../doctorFiles.js";
import { layer } from "../compose/siteConfig.js";
import { SCHEMA } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

const SILENT: Logger = {
  event() {
    return undefined;
  },
  child() {
    return SILENT;
  },
};

const EFFECTS = {
  terminal: TERMINAL_NOTICE_EFFECT,
  merge: MERGE_EFFECT,
  fixPush: FIX_PUSH_EFFECT,
  onRefused: ON_REFUSED_EFFECT,
  line: MERGE_LINE_EFFECT,
  shadowFlag: SHADOW_EFFECT_FLAG,
};

/** Three cleaning intervals: a worker cleans every {@link CLEAN_EVERY_MS}. */
const JANITOR_LATE_MS = 3 * CLEAN_EVERY_MS;
const FORGE_DEADLINE_MS = 15_000;
const FORGE_TOTAL_DEADLINE_MS = 60_000;

/** Adapts `Db` to the resource store. The values are already SQL parameters. */
const rowsOf = (db: Db): Queryable => ({
  query: (text, values = []) => db.query(text, values as readonly SqlParam[]),
});

/** One code host whose credential could not be prepared. The error text is dropped. */
function unreadableForge(
  config: HailConfig,
  access: readonly RepoAccess[],
  forgeId: string,
  notChecked = false,
): ForgeFacts[] {
  const forge = config.forges[forgeId];
  const repo = access.find((item) => item.forgeId === forgeId);
  if (forge === undefined || repo === undefined) return [];
  if (forge.kind !== "github") return [{ kind: "unwired", forgeId }];
  return [
    {
      kind: "look",
      forgeId,
      repo: repo.slug,
      needs: needsOf(access, forgeId),
      signedIn: "unreadable",
      shown: {},
      ...(notChecked ? { notChecked: true } : {}),
    },
  ];
}

/** The repositories this instance serves, as {@link needsOf} wants them. */
function accessOf(config: HailConfig): RepoAccess[] {
  return servedRepos(config).flatMap((slug) => {
    const repo = config.repos[slug];
    if (repo === undefined) return [];
    return [
      {
        forgeId: repo.forge,
        slug,
        live: routeRepo(config, slug) === "live",
        fixes: repo.fix.enabled && repo.roles.fix !== undefined,
        branchUpdates: repo.sync.policy === "merge-base",
        merges: repo.merge.mode !== "manual" && repo.merge.mode !== "dry-run",
        publishChecks: repo.checks.publish.enabled,
      },
    ];
  });
}

/** The reads `hail doctor` and `hail report` share. `close` closes the database, if one was opened. */
export function installation(
  context: CliContext,
  args: ParsedArgs,
): {
  readonly ports: DoctorPorts;
  readonly close: () => Promise<void>;
  readonly config: () => HailConfig | null;
} {
  let loaded: HailConfig | null = null;
  let configDir = ".";
  let db: Db | undefined;
  const clockDifferences = new Map<string, number>();
  const configPath = args.flags["config"];
  const schema = args.flags["schema"];

  const open = async (): Promise<Db> => {
    if (db !== undefined) return Promise.resolve(db);
    const url = context.env[ENV_DATABASE_URL];
    if (url === undefined || url.trim() === "") return Promise.reject(new Error("unset"));
    db = context.connectDb({
      connectionString: url,
      maxConnections: 1,
      connectTimeoutMs: 10_000,
      ...(typeof schema === "string" ? { schema } : {}),
    });
    await db.query("SET statement_timeout = 10000");
    await db.query("SET lock_timeout = 5000");
    return db;
  };

  const nowOf = async (base: Db): Promise<Date> => {
    const clock = await base.query<{ at: Date }>("SELECT now() AS at");
    return clock.rows[0]?.at ?? context.clock.now();
  };

  /** The rest is checked against the file, which is there also when the database is not. */
  const websiteChanges = async (raw: unknown): Promise<"fit" | "refused" | "unread"> => {
    if (loaded?.website?.changes?.enabled !== true) return "fit";
    try {
      const read = await readSiteTree(await open());
      return layer(raw, read, context.clock.now()).state === "refused" ? "refused" : "fit";
    } catch {
      return "unread";
    }
  };

  const ports: DoctorPorts = {
    async config() {
      try {
        const loadedFrom = await loadConfig({
          env: context.env,
          files: context.files,
          ...(typeof configPath === "string" ? { path: configPath } : {}),
        });
        const source =
          loadedFrom.origin.kind === "env"
            ? decodeInline(context.env[ENV_INLINE] ?? "").text
            : await context.files.readText(loadedFrom.origin.path);
        const check = checkConfig(source);
        if (!check.ok) return { state: "invalid" };
        loaded = loadedFrom.config;
        configDir =
          loadedFrom.origin.kind === "file"
            ? path.dirname(path.resolve(loadedFrom.origin.path))
            : ".";
        const website = await websiteChanges(loadedFrom.raw);
        return {
          state: "loaded",
          warnings: check.warnings.length,
          stopsWorker: check.startProblems.length > 0,
          ...(website === "fit" ? {} : { website }),
        };
      } catch (error) {
        if (error instanceof ConfigError) return { state: "invalid" };
        throw error;
      }
    },
    async database() {
      if ((context.env[ENV_DATABASE_URL] ?? "").trim() === "") return { state: "unset" };
      try {
        const status = await schemaStatus(await open(), await context.readMigrations());
        return { state: status.state };
      } catch {
        return { state: "unreachable" };
      }
    },
    async worker() {
      const base = await open();
      const [list, now] = [await new PgWorkerPresenceStore(base).list(), await nowOf(base)];
      const alive = list
        .filter((row) => row.alive)
        .sort(
          (a, b) =>
            a.startedAt.getTime() - b.startedAt.getTime() || a.version.localeCompare(b.version),
        );
      return {
        running: alive.length,
        versions: alive.map((row) => row.version),
        withAgent: alive.some((row) => row.capabilities.has("agent")),
        needsAgent: loaded !== null && agentsInUse(loaded).size > 0,
        scheduled: loaded?.worker.scheduled ?? false,
        expectedVersion: context.version,
        lastSign: list.reduce<Date | null>(
          (best, row) => (best === null || row.lastSeenAt > best ? row.lastSeenAt : best),
          null,
        ),
        stoppedCleanly: newestWorkerStoppedCleanly(list),
        now,
      };
    },
    async work(): Promise<WorkFacts> {
      const base = await open();
      const result = await base.query<{
        due: number;
        busy: boolean;
        activity: Date | null;
        now: Date;
        due_at: Date | null;
      }>(`SELECT count(*) FILTER (WHERE state = 'queued' AND available_at <= now())::int AS due,
                 bool_or(state = 'claimed' AND heartbeat_at > now() - interval '2 minutes') AS busy,
                 GREATEST(max(claimed_at), max(finished_at)) AS activity,
                 min(available_at) FILTER (WHERE state = 'queued' AND available_at <= now()) AS due_at,
                 now() AS now
            FROM job`);
      const row = result.rows[0];
      return {
        due: row?.due ?? 0,
        busyHeartbeat: row?.busy ?? false,
        lastActivityAt: row?.activity ?? null,
        oldestDueAt: row?.due_at ?? null,
        now: row?.now ?? context.clock.now(),
      };
    },
    async stuck() {
      if (loaded === null) return null;
      const after = loaded.jobs.stuck_after;
      const afterMs = after === 0 || after === "0" ? 0 : (tryParseDuration(after) ?? 0);
      if (afterMs === 0) return null;
      const list = await readStatus(await open(), { repos: null }, EFFECTS);
      const config = loaded;
      const entries = stuckEntriesOf(list, (repo) => routeRepo(config, repo) === "live");
      return judgeStuck(entries, afterMs, list.readAt);
    },
    async quickSettings(): Promise<QuickSettingsFacts> {
      const base = await open();
      const pausedRoles: string[] = [];
      if (loaded !== null) {
        const roles = new Map<string, Set<string>>();
        for (const slug of servedRepos(loaded)) {
          const repo = loaded.repos[slug];
          if (repo === undefined) continue;
          for (const role of ["review", "fix", "resolve"] as const) {
            const seat = repo.roles[role];
            if (seat === undefined) continue;
            const ids = seatAgentIds(seat);
            if (ids.length > 0) roles.set(role, new Set([...(roles.get(role) ?? []), ...ids]));
          }
        }
        pausedRoles.push(...(await readPausedRoles(base, roles)));
      }
      const switched = await base.query<{ on: boolean }>(
        `SELECT COALESCE((SELECT value <> 'false'::jsonb FROM runtime_config
           WHERE key = 'merge.kill_switch'), false) AS on`,
      );
      return {
        pausedRoles,
        killSwitch: switched.rows[0]?.on ?? false,
      };
    },
    async disk() {
      if (loaded === null) return { state: "skipped" };
      const root = loaded.workspace.root;
      if (root === undefined) return { state: "unset" };
      const host = loaded.workspace.host_root;
      try {
        const space =
          host === undefined
            ? await readDiskSpace(root)
            : await fullerDisk([path.resolve(root), path.resolve(host)]);
        if (space === null) return { state: "unreadable" };
        return {
          state: space.freeBytes < bytes(loaded.workspace.min_free_disk) ? "below" : "above",
        };
      } catch {
        return { state: "unreadable" };
      }
    },
    memory(): Promise<SpaceFacts> {
      const say = (state: SpaceFacts["state"]): Promise<SpaceFacts> => Promise.resolve({ state });
      if (loaded === null) return say("skipped");
      const floor = loaded.jobs.min_free_memory;
      try {
        const sample = systemMemoryProbe().sample();
        if (!Number.isFinite(sample.availableBytes) || sample.availableBytes < 0) {
          return say("unreadable");
        }
        return say(sample.availableBytes < bytes(floor) ? "below" : "above");
      } catch {
        return say("unreadable");
      }
    },
    async forges() {
      if (loaded === null) return [];
      const config = loaded;
      const access = accessOf(config);
      if (access.length === 0) return [{ kind: "none" }];
      let secrets;
      try {
        secrets = composeSecrets(config, {
          env: context.env,
          files: context.files,
          now: () => context.clock.now(),
        });
      } catch {
        return [...new Set(access.map((repo) => repo.forgeId))].flatMap((forgeId) =>
          unreadableForge(config, access, forgeId),
        );
      }
      const deps = { secrets, fetch: context.fetch, clock: context.clock, log: SILENT };
      const facts: ForgeFacts[] = [];
      const startedAt = Date.now();
      const reportedUnreadable = new Set<string>();
      for (const repo of access) {
        const forgeId = repo.forgeId;
        const dateHeader = (value: string | undefined) => {
          if (value === undefined) return;
          const hostTime = Date.parse(value);
          if (Number.isFinite(hostTime))
            clockDifferences.set(forgeId, context.clock.now().getTime() - hostTime);
        };
        const forge = config.forges[forgeId];
        if (forge === undefined) continue;
        if (forge.kind !== "github") {
          facts.push({ kind: "unwired", forgeId });
          continue;
        }
        if (Date.now() - startedAt >= FORGE_TOTAL_DEADLINE_MS) {
          if (!reportedUnreadable.has(forgeId)) {
            reportedUnreadable.add(forgeId);
            facts.push(...unreadableForge(config, access, forgeId, true));
          }
          continue;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const look = await Promise.race([
          shownAccess(
            forgeId,
            config,
            { forgeId, slug: repo.slug },
            { ...deps, onDateHeader: dateHeader },
          ),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("deadline")),
              Math.min(
                FORGE_DEADLINE_MS,
                Math.max(1, FORGE_TOTAL_DEADLINE_MS - (Date.now() - startedAt)),
              ),
            );
            timer.unref();
          }),
        ])
          .finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          })
          .catch(() => null);
        if (look === null) {
          if (!reportedUnreadable.has(forgeId)) {
            reportedUnreadable.add(forgeId);
            facts.push(...unreadableForge(config, access, forgeId));
          }
          continue;
        }
        const shown =
          look.contentsWrite === undefined
            ? look.reach === undefined
              ? {}
              : grantsFromToken(look.reach, look.mergeSettings === true)
            : grantsFromApp(look.contentsWrite);
        facts.push({
          kind: "look",
          forgeId,
          repo: repo.slug,
          needs: needsOf(access, forgeId),
          signedIn: look.signedIn,
          shown,
        });
      }
      return facts;
    },
    async agents() {
      if (loaded === null) return [];
      const ids = [...agentsInUse(loaded)].sort();
      if (ids.length === 0) return [{ kind: "none" }];
      const host = createNodeProcessHost({ hostEnv: context.env, platform: context.platform });
      let runners;
      try {
        runners = await composeRunners(loaded, {
          files: context.files,
          configDir,
          platform: context.platform,
          processHost: host,
          probe: versionProbe(host, configDir, context.env, context.platform),
        });
      } catch {
        return [{ kind: "unprepared" }];
      }
      const present: Record<string, string> = {};
      for (const [name, value] of Object.entries(context.env)) {
        if (value !== undefined) present[name] = value;
      }
      const facts: AgentFacts[] = [];
      for (const id of ids) {
        const program = runners.programOf(id);
        if (program === null) {
          facts.push({ kind: "direct", agent: id });
          continue;
        }
        const found = resolveCommand(
          {
            command: program.command,
            args: [],
            cwd: configDir,
            env: present,
            platform: context.platform,
          },
          nodeCommandFs,
        );
        if (!found.ok) {
          facts.push({ kind: "missing", agent: id });
          continue;
        }
        const runner = runners.registry.get(id);
        const probe = runner?.family === "cli" ? runner.probe?.bind(runner) : undefined;
        if (probe === undefined) {
          facts.push({ kind: "no-probe", agent: id });
          continue;
        }
        try {
          const result = await probe();
          const text = result.ok ? result.version : undefined;
          const version = text === undefined ? null : quotedVersion(text);
          if (text === undefined) facts.push({ kind: "no-version", agent: id });
          else if (version === null) facts.push({ kind: "odd", agent: id });
          else facts.push({ kind: "ok", agent: id, version });
        } catch {
          facts.push({ kind: "failed", agent: id });
        }
      }
      return facts;
    },
    async events() {
      const config = loaded;
      if (config === null) return [{ state: "no-repo" }];
      const repos = servedRepos(config);
      if (repos.length === 0) return [{ state: "no-repo" }];
      try {
        const base = await open();
        const [found, now] = [await readLastEvents(base, repos), await nowOf(base)];
        return repos.map((repo) => {
          const repoConfig = config.repos[repo];
          const webhookExpected =
            repoConfig !== undefined && config.forges[repoConfig.forge]?.webhook.enabled === true;
          const pollingExpected =
            repoConfig !== undefined && config.forges[repoConfig.forge]?.polling.enabled === true;
          const rows = found.get(repo.toLowerCase()) ?? [];
          if (rows.length === 0)
            return {
              state: "none" as const,
              repo,
              webhookExpected,
              pollingExpected,
            };
          const newest = (via: "webhook" | "poll") => rows.find((row) => row.via === via);
          const webhook = newest("webhook");
          const poll = newest("poll");
          const row = webhook ?? poll;
          if (row === undefined)
            return {
              state: "none" as const,
              repo,
              webhookExpected,
              pollingExpected,
            };
          const ageMs = now.getTime() - row.at.getTime();
          const webhookAgeMs =
            webhook === undefined ? undefined : now.getTime() - webhook.at.getTime();
          const pollAgeMs = poll === undefined ? undefined : now.getTime() - poll.at.getTime();
          return {
            state: "seen" as const,
            repo,
            ageMs,
            via: webhook !== undefined && poll !== undefined ? ("both" as const) : row.via,
            stale:
              (webhookExpected && (webhookAgeMs === undefined || webhookAgeMs > EVENT_STALE_MS)) ||
              (pollingExpected && (pollAgeMs === undefined || pollAgeMs > EVENT_STALE_MS)),
            webhookExpected,
            pollingExpected,
            ...(webhookAgeMs === undefined ? {} : { webhookAgeMs }),
            ...(pollAgeMs === undefined ? {} : { pollAgeMs }),
          };
        });
      } catch {
        return [{ state: "failed" }];
      }
    },
    async eventArrivals() {
      const config = loaded;
      if (config === null) return [];
      const forgeIds = [
        ...new Set(
          servedRepos(config).flatMap((repo) => {
            const repoConfig = config.repos[repo];
            if (repoConfig === undefined) return [];
            const forge = config.forges[repoConfig.forge];
            return forge?.kind === "github" && forge.auth.type === "app" && forge.webhook.enabled
              ? [repoConfig.forge]
              : [];
          }),
        ),
      ];
      if (forgeIds.length === 0) return [];
      try {
        const base = await open();
        const store = new PgEventArrivalStore(base);
        return await Promise.all(
          forgeIds.map(async (forgeId) => {
            const record = await store.get(forgeId);
            if (record === null) return { state: "missing" as const, forgeId };
            return {
              state: record.state === "unread" ? ("unread" as const) : ("record" as const),
              forgeId,
              lookedAtAgeMs: context.clock.now().getTime() - record.lookedAt.getTime(),
              result: record.state === "unread" ? ("ok" as const) : record.state,
              failed: record.failed,
              lost: record.lost,
              newestGoodAt: record.newestGoodAt,
            };
          }),
        );
      } catch {
        return forgeIds.map((forgeId) => ({ state: "unread" as const, forgeId }));
      }
    },
    clockSkew() {
      return Promise.resolve(
        [...clockDifferences].map(([forgeId, differenceMs]) => ({ forgeId, differenceMs })),
      );
    },
    async secrets() {
      if (loaded === null) return [];
      const files = fileSecrets(loaded);
      if (files.length === 0) return [{ state: "none" }];
      const windows = context.platform === "win32";
      const facts: SecretFacts[] = [];
      for (const file of files) {
        facts.push({
          state: "file",
          setting: file.setting,
          stat: await inspectFile(file.path),
          windows,
        });
      }
      return facts;
    },
    async janitor() {
      try {
        const base = await open();
        const store = new PgResourceStore(rowsOf(base));
        const [hosts, workers, now] = [
          await store.listHosts(),
          await new PgWorkerPresenceStore(base).list(),
          await store.hostClock(),
        ];
        const live = [
          ...new Set(workers.filter((worker) => worker.alive).map((worker) => worker.host)),
        ];
        if (live.length === 0) {
          return janitorFromHostSigns(hosts, now, JANITOR_LATE_MS);
        }
        const byHost = new Map(hosts.map((host) => [host.host, host]));
        const late = live.filter((host) => {
          const row = byHost.get(host);
          return row === undefined || now.getTime() - row.lastSeenAt.getTime() > JANITOR_LATE_MS;
        }).length;
        return { state: "hosts", checked: live.length, late };
      } catch {
        return { state: "failed" };
      }
    },
    async notices() {
      try {
        const list = await readStatus(await open(), { repos: null }, EFFECTS);
        const openNotices = list.entries.filter(
          (entry) => entry.status.state === "needs-you",
        ).length;
        return { state: "count", open: openNotices };
      } catch {
        return { state: "failed" };
      }
    },
    async backup(): Promise<BackupFacts> {
      const dir = context.env["HAIL_BACKUP_DIR"];
      if (dir === undefined || dir.trim() === "") return { state: "unset" };
      if (context.files.listFiles === undefined) return { state: "unreadable" };
      try {
        const files = await context.files.listFiles(dir);
        const dumps = files.flatMap((file) => {
          const at = backupNameTime(file.name);
          return at === null ? [] : [at];
        });
        const newest = dumps.reduce<Date | null>(
          (latest, at) => (latest === null || at > latest ? at : latest),
          null,
        );
        if (newest === null) return { state: "none" };
        return {
          state: "seen",
          ageMs: context.clock.now().getTime() - newest.getTime(),
        };
      } catch {
        return { state: "unreadable" };
      }
    },
    async backupCopy(): Promise<BackupCopyFacts> {
      const target = context.env["HAIL_BACKUP_COPY_URL"];
      if (target === undefined || target.trim() === "") return { state: "unset" };
      const dir = context.env["HAIL_BACKUP_DIR"];
      if (dir === undefined || dir.trim() === "") return { state: "no-directory" };
      try {
        const record = readBackupCopyRecord(
          await context.files.readText(path.join(dir, "copy-state.json")),
        );
        if (record === null) return { state: "missing" };
        const now = context.clock.now().getTime();
        const dumpAt = backupNameTime(record.dump);
        if (dumpAt === null) return { state: "missing" };
        return {
          state: "seen",
          copiedAgeMs: now - Date.parse(record.copiedAt),
          dumpAgeMs: now - dumpAt.getTime(),
          signInRemainingMs: Date.parse(record.signInEnds) - now,
        };
      } catch {
        return { state: "missing" };
      }
    },
  };

  return {
    ports,
    config: () => loaded,
    close: async () => {
      await db?.close().catch(() => undefined);
    },
  };
}

/**
 * Exit codes: 0 when no check is a problem, 1 when one is, 2 for a usage error.
 * A warning does not fail. `--quick` is the alive checks only.
 */
export const doctorCommand: Command = {
  path: ["doctor"],
  summary: "Check this installation, one line per check (reads only, writes nothing)",
  positionals: [],
  flags: [
    { name: "json", kind: "boolean", help: "Print the checks as JSON" },
    {
      name: "quick",
      kind: "boolean",
      help: "Only the alive checks: configuration, database and migration, a live worker, free disk and memory",
    },
    {
      name: "config",
      kind: "value",
      placeholder: "<file>",
      help: "The configuration file. Omitted: HAIL_CONFIG, HAIL_CONFIG_FILE, then hail.config.yaml",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const { ports, close } = installation(context, args);
    try {
      const checks = await gatherDoctor(ports, { quick: args.flags["quick"] === true });
      context.stdout(formatDoctor(checks, args.flags["json"] === true));
      return doctorExit(checks);
    } catch {
      context.stderr("hail: doctor failed (unknown error)\n");
      return EXIT_FAILURE;
    } finally {
      await close();
    }
  },
};
