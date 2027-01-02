/**
 * The judgements of `hail doctor`. Pure: a fact in, one line out. A read that
 * failed is a fact the caller already turned into a problem; nothing here
 * throws, prints a secret, or prints the value of a setting.
 */

/** How serious a check is. A warning does not fail the command. */
export type Level = "ok" | "warning" | "problem";

/** What a line is about. The report replaces the value; the command prints it. */
export type SubjectKind =
  "repo" | "forge" | "agent" | "secret" | "path" | "login" | "title" | "address" | "id";

/** One thing a line names. The value is never copied into `detail`. */
export interface Subject {
  readonly kind: SubjectKind;
  readonly value: string;
}

/** One check. `detail` is a sentence this file wrote. */
export interface Check {
  readonly id: string;
  readonly level: Level;
  readonly detail: string;
  readonly about: readonly Subject[];
  readonly notChecked?: boolean;
}

/** What a configured mode can need from a code host. The words are Hail's. */
export const NEEDS = ["read", "post", "push", "merge", "checks"] as const;

/** One need. */
export type Need = (typeof NEEDS)[number];

/**
 * The checks that `hail doctor --quick` always runs; the watcher uses this run.
 * `backup`, `backup-copy` and `arrival` join them where backups or a second
 * copy are set, or an App gets webhooks.
 */
export const QUICK_IDS = [
  "config",
  "database",
  "worker",
  "disk",
  "memory",
  "work",
  "stuck",
  "agents",
  "writes",
] as const;

/** A clean stop this recent is a schedule, not an outage. */
export const WORKER_START_GRACE_MS = 15 * 60 * 1000;

/** An event older than this is worth a warning. */
export const EVENT_STALE_MS = 7 * 24 * 60 * 60 * 1000;

const line = (id: string, level: Level, detail: string, about: readonly Subject[] = []): Check => ({
  id,
  level,
  detail,
  about,
});

const subject = (kind: SubjectKind, value: string): Subject => ({ kind, value });

/** Exit 1 when any check is a problem. A warning stays 0. */
export function doctorExit(checks: readonly Check[]): 0 | 1 {
  return checks.some((check) => check.level === "problem") ? 1 : 0;
}

/** One line per check, or one JSON document. Neither contains a value this file was not given in `detail`. */
export function formatDoctor(checks: readonly Check[], json: boolean): string {
  if (!json) {
    return checks
      .map((check) => {
        const who = check.about.map((item) => item.value).join(", ");
        const text = who === "" ? check.detail : `${check.detail} (${who})`;
        return `${check.level.padEnd(7)} ${check.id.padEnd(8)} ${text}\n`;
      })
      .join("");
  }
  const body = {
    checks: checks.map((check) => ({
      id: check.id,
      level: check.level,
      detail: check.detail,
      about: check.about.map((item) => ({ kind: item.kind, value: item.value })),
      ...(check.notChecked === true ? { notChecked: true } : {}),
    })),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** What loading the configuration found. `loaded` still has a configuration to check the rest against. */
export type ConfigFacts =
  | { readonly state: "invalid" }
  | {
      readonly state: "loaded";
      readonly warnings: number;
      readonly stopsWorker: boolean;
      /** Whether the changes made on the website count. Absent: they do, or there are none. */
      readonly website?: "refused" | "unread";
    };

/** Whether later checks that need the configuration can run. */
export function configUsable(facts: ConfigFacts): boolean {
  return facts.state === "loaded";
}

/** The configuration check. */
export function judgeConfig(facts: ConfigFacts): Check {
  if (facts.state === "invalid") {
    return line("config", "problem", "the configuration does not load. Run hail config check");
  }
  if (facts.stopsWorker) {
    return line(
      "config",
      "problem",
      "the configuration loads, and a worker does not start with it. Run hail config check",
    );
  }
  if (facts.website !== undefined) {
    return line(
      "config",
      "problem",
      facts.website === "refused"
        ? "changes made on the website do not fit, so no agent is started. Run hail config check --stored"
        : "the changes made on the website cannot be read from the database",
    );
  }
  if (facts.warnings > 0) {
    return line(
      "config",
      "warning",
      "the configuration is valid and has warnings. Run hail config check",
    );
  }
  return line("config", "ok", "the configuration is valid");
}

/** What comparing the database found. */
export type DatabaseFacts =
  | { readonly state: "unset" | "unreachable" }
  | { readonly state: "current" | "behind" | "ahead" | "changed" };

/** The database check. */
export function judgeDatabase(facts: DatabaseFacts): Check {
  if (facts.state === "unset") {
    return line("database", "problem", "HAIL_DATABASE_URL is not set");
  }
  if (facts.state === "unreachable") {
    return line(
      "database",
      "problem",
      "the database could not be reached. Check HAIL_DATABASE_URL and that Postgres answers",
    );
  }
  if (facts.state === "behind") {
    return line("database", "problem", "the schema is behind this build. Run hail migrate");
  }
  if (facts.state === "ahead") {
    return line(
      "database",
      "problem",
      "the schema is ahead of this build. Install the build that matches it",
    );
  }
  if (facts.state === "changed") {
    return line("database", "problem", "an applied migration differs from this build");
  }
  return line("database", "ok", "the schema is the one this build ships");
}

/** What the worker rows showed. */
export interface WorkerFacts {
  readonly running: number;
  readonly versions: readonly string[];
  readonly lastSign: Date | null;
  readonly stoppedCleanly: boolean;
  readonly now: Date;
  readonly expectedVersion?: string;
  readonly scheduled?: boolean;
  readonly needsAgent?: boolean;
  readonly withAgent?: boolean;
}

/** Queue progress facts; a fresh claimed heartbeat means long work is alive. */
export interface WorkFacts {
  readonly due: number;
  readonly busyHeartbeat: boolean;
  readonly lastActivityAt: Date | null;
  readonly oldestDueAt?: Date | null;
  readonly now: Date;
}

export const WORK_STALLED_MS = 30 * 60 * 1000;

export interface QuickSettingsFacts {
  readonly pausedRoles: readonly string[];
  readonly killSwitch: boolean;
}

/** Operator-controlled pauses are warnings because they explain lack of writes. */
export function judgeQuickSettings(facts: QuickSettingsFacts): Check[] {
  return [
    ...(facts.pausedRoles.length === 0
      ? [line("agents", "ok", "at least one configured agent is available")]
      : facts.pausedRoles.map((role) =>
          line(
            "agents",
            "warning",
            `every agent for role ${role} is paused. Run hail breaker list`,
            [subject("id", role)],
          ),
        )),
    line(
      "writes",
      facts.killSwitch ? "warning" : "ok",
      facts.killSwitch
        ? "the kill switch is on; merges are stopped. Run hail kill-switch status"
        : "the kill switch is off",
    ),
  ];
}

/** What `hail status` says of a pull request or an issue, with its safe thread name. */
export interface StuckEntry {
  readonly name: string;
  readonly live: boolean;
  /** The status itself says that it is stuck, whoever has to look at it. */
  readonly stuck: boolean;
  readonly who: string;
  readonly since: Date | null;
  /** Finished, being worked on, or something else has to move first. */
  readonly over: boolean;
  readonly notNow: boolean;
  readonly nextLookAt: Date | null;
}

/** Work that did not move for longer than it may, and that waits for no person. */
export function judgeStuck(
  entries: readonly StuckEntry[],
  afterMs: number,
  now: Date,
): Check | null {
  if (afterMs === 0) return null;
  const stuck = entries
    .filter(
      (entry) =>
        !entry.over &&
        entry.live &&
        (entry.stuck || entry.who === "nobody") &&
        !entry.notNow &&
        entry.since !== null &&
        (entry.nextLookAt === null || entry.nextLookAt.getTime() <= now.getTime()) &&
        now.getTime() - entry.since.getTime() > afterMs,
    )
    .sort(
      (a, b) =>
        (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0) || a.name.localeCompare(b.name),
    );
  if (stuck.length === 0) return line("stuck", "ok", "nothing has stood still for too long");
  const listed = stuck
    .slice(0, 5)
    .map(
      ({ name, since }) =>
        `${name} (${ageOf(now.getTime() - (since?.getTime() ?? now.getTime()))})`,
    );
  return line(
    "stuck",
    "problem",
    `${String(stuck.length)} pull request(s) or issue(s) stand still, and Hail waits for no person there: ${listed.join(", ")}`,
    stuck.map(({ name }) => subject("id", name)),
  );
}

/** Due work is stuck only when no job has progressed and no claimed job is beating. */
export function judgeWork(facts: WorkFacts): Check {
  if (facts.due === 0 || facts.busyHeartbeat)
    return line("work", "ok", "due jobs are moving or none are waiting");
  const reference = [facts.lastActivityAt, facts.oldestDueAt]
    .filter((value): value is Date => value !== null && value !== undefined)
    .reduce<Date | null>(
      (latest, value) => (latest === null || value > latest ? value : latest),
      null,
    );
  const quiet = reference === null || facts.now.getTime() - reference.getTime() > WORK_STALLED_MS;
  return quiet
    ? line(
        "work",
        "problem",
        "jobs have been due with no progress for 30 minutes. Check worker services and hail status",
      )
    : line("work", "ok", "due jobs have recent activity");
}

/** The newest finished nightly dump, or why it cannot be checked. */
export type BackupFacts =
  | { readonly state: "unset" | "none" | "unreadable" }
  | { readonly state: "seen"; readonly ageMs: number };

/** A configured backup must be newer than 26 hours. */
export function judgeBackup(facts: BackupFacts): Check {
  if (facts.state === "unset")
    return line("backup", "warning", "HAIL_BACKUP_DIR is not set; nightly backups are not checked");
  if (facts.state === "none")
    return line("backup", "problem", "no finished database backup was found");
  if (facts.state === "unreadable")
    return line("backup", "problem", "the backup directory could not be read");
  if (facts.state !== "seen") return line("backup", "problem", "the backup check failed");
  if (facts.ageMs < 0)
    return line("backup", "problem", "the newest finished database backup has a future timestamp");
  if (facts.ageMs > 26 * 60 * 60 * 1000)
    return line("backup", "problem", "the newest finished database backup is older than 26 hours");
  return line("backup", "ok", "the newest finished database backup is recent");
}

/** Parse the UTC timestamp from a finished dump name, never from filesystem mtime. */
export function backupNameTime(name: string): Date | null {
  const match = /^hail-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump$/u.exec(name);
  if (match === null) return null;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The copy script's state record, accepted only when every field is well formed. */
export interface BackupCopyRecord {
  readonly version: 1;
  readonly dump: string;
  readonly copiedAt: string;
  readonly bytes: number;
  readonly signInEnds: string;
}

/** Parse the on-disk record as untrusted input. Keep in step with backup-copy.mjs. */
export function readBackupCopyRecord(text: string): BackupCopyRecord | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (
      record["version"] !== 1 ||
      typeof record["dump"] !== "string" ||
      backupNameTime(record["dump"]) === null ||
      typeof record["copiedAt"] !== "string" ||
      !Number.isFinite(Date.parse(record["copiedAt"])) ||
      new Date(record["copiedAt"]).toISOString() !== record["copiedAt"] ||
      typeof record["bytes"] !== "number" ||
      !Number.isSafeInteger(record["bytes"]) ||
      record["bytes"] <= 0 ||
      typeof record["signInEnds"] !== "string" ||
      !Number.isFinite(Date.parse(record["signInEnds"]))
    )
      return null;
    return {
      version: 1,
      dump: record["dump"],
      copiedAt: record["copiedAt"],
      bytes: record["bytes"],
      signInEnds: record["signInEnds"],
    };
  } catch {
    return null;
  }
}

export type BackupCopyFacts =
  | { readonly state: "unset" | "no-directory" | "missing" }
  | {
      readonly state: "seen";
      readonly copiedAgeMs: number;
      readonly dumpAgeMs: number;
      readonly signInRemainingMs: number;
    };

/** Check that a second copy exists, is current, and its sign-in certificate remains valid. */
export function judgeBackupCopy(facts: BackupCopyFacts): Check {
  if (facts.state === "unset")
    return line("backup-copy", "warning", "no target is set; the backup has no second copy");
  if (facts.state === "no-directory")
    return line("backup-copy", "problem", "HAIL_BACKUP_DIR is not set while a copy target is set");
  if (facts.state !== "seen") return line("backup-copy", "problem", "no copy was recorded");
  if (facts.copiedAgeMs < 0)
    return line("backup-copy", "problem", "the recorded copy time is in the future");
  if (facts.dumpAgeMs < 0)
    return line("backup-copy", "problem", "the copied backup has a future timestamp");
  if (facts.dumpAgeMs > 26 * 60 * 60 * 1000)
    return line("backup-copy", "problem", "the copied backup is older than 26 hours");
  if (facts.signInRemainingMs <= 0)
    return line("backup-copy", "problem", "the copy sign-in certificate has expired");
  if (facts.signInRemainingMs <= 30 * 24 * 60 * 60 * 1000)
    return line("backup-copy", "warning", "the copy sign-in certificate expires within 30 days");
  return line("backup-copy", "ok", "the second backup copy is recent");
}

/** The worker check. A version that is not a plain Hail version is printed as `?`. */
export function judgeWorker(facts: WorkerFacts, plain: (text: string) => string): Check {
  if (facts.running > 0) {
    if (facts.needsAgent === true && facts.withAgent === false) {
      return line(
        "worker",
        "problem",
        "workers are alive, but none can run an AI agent. Start hail worker --capabilities agent",
      );
    }
    const versions = facts.versions.map(plain);
    const listed = versions.length === 0 ? "unknown" : versions.join(", ");
    if (
      facts.expectedVersion !== undefined &&
      versions.some((version) => version !== plain(facts.expectedVersion ?? ""))
    ) {
      return line(
        "worker",
        "warning",
        `${String(facts.running)} worker(s) are alive with another version. Restart it after an update. Versions: ${listed}`,
      );
    }
    return line(
      "worker",
      "ok",
      `${String(facts.running)} worker(s) are alive. Versions: ${listed}`,
    );
  }
  if (facts.lastSign === null) {
    return line("worker", "problem", "no worker has signed in. Start hail worker");
  }
  const age = facts.now.getTime() - facts.lastSign.getTime();
  if (facts.stoppedCleanly && facts.scheduled === true) {
    return line(
      "worker",
      "warning",
      "no worker is running. Its clean stop is expected because worker.scheduled is enabled",
    );
  }
  if (age <= WORKER_START_GRACE_MS) {
    return line(
      "worker",
      "warning",
      "no worker is running yet; the last sign was within the 15 minute start grace period",
    );
  }
  return line(
    "worker",
    "problem",
    facts.stoppedCleanly
      ? "no worker is running and worker.scheduled is off. Start hail worker"
      : "no worker is running. The last one fell silent without stopping. Start hail worker",
  );
}

/** Free space against a floor. `unset` is a disk whose root was not configured. */
export type SpaceFacts =
  { readonly state: "unset" | "unreadable" | "below" | "above" } | { readonly state: "skipped" };

/** The disk check. It names the setting and not how many bytes were free. */
export function judgeDisk(facts: SpaceFacts): Check {
  return judgeSpace("disk", "workspace.min_free_disk", facts);
}

/** The memory check. It names the setting and not how many bytes were free. */
export function judgeMemory(facts: SpaceFacts): Check {
  return judgeSpace("memory", "jobs.min_free_memory", facts);
}

function judgeSpace(id: "disk" | "memory", setting: string, facts: SpaceFacts): Check {
  if (facts.state === "skipped") {
    return line(id, "problem", "not checked because the configuration did not load");
  }
  if (facts.state === "unset") {
    return line(id, "warning", "workspace.root is not set, so free disk was not compared");
  }
  if (facts.state === "unreadable") {
    return line(id, "problem", `free space could not be read (${setting})`);
  }
  if (facts.state === "below") {
    const consequence =
      id === "disk"
        ? "jobs that need a checkout wait in the queue"
        : "the worker waits before starting another heavy job";
    return line(
      id,
      "warning",
      `free space is below ${setting}; ${consequence}. Free space or lower the floor`,
    );
  }
  return line(id, "ok", `free space is at or above ${setting}`);
}

/** One served repository, as far as access is concerned. */
export interface RepoAccess {
  readonly forgeId: string;
  readonly slug: string;
  readonly live: boolean;
  readonly fixes: boolean;
  readonly branchUpdates: boolean;
  readonly merges: boolean;
  readonly publishChecks: boolean;
}

/** The needs of one code host, from the repositories it serves. */
export function needsOf(repos: readonly RepoAccess[], forgeId: string): Need[] {
  const mine = repos.filter((repo) => repo.forgeId === forgeId);
  const need = new Set<Need>();
  if (mine.length > 0) need.add("read");
  for (const repo of mine) {
    if (!repo.live) continue;
    need.add("post");
    if (repo.fixes || repo.branchUpdates) need.add("push");
    if (repo.merges) need.add("merge");
    if (repo.publishChecks) need.add("checks");
  }
  return NEEDS.filter((name) => need.has(name));
}

/** What one code host showed. A missing grant was not shown; `false` was refused. */
export interface ForgeLook {
  readonly forgeId: string;
  readonly repo: string;
  readonly needs: readonly Need[];
  readonly signedIn: "yes" | "no" | "unreadable";
  readonly shown: Partial<Record<Need, boolean>>;
  readonly notChecked?: boolean;
}

/** One code host, or the fact that there is none, or that its kind is not wired. */
export type ForgeFacts =
  | { readonly kind: "none" }
  | { readonly kind: "unwired"; readonly forgeId: string }
  | ({ readonly kind: "look" } & ForgeLook);

/** The code-host checks, one per host. */
export function judgeForges(facts: readonly ForgeFacts[]): Check[] {
  if (facts.length === 0 || facts.every((fact) => fact.kind === "none")) {
    return [line("forge", "ok", "no code host is configured")];
  }
  return facts.filter((fact) => fact.kind !== "none").map(judgeForge);
}

function judgeForge(facts: Exclude<ForgeFacts, { kind: "none" }>): Check {
  const about = [subject("forge", facts.forgeId)];
  if (facts.kind === "unwired") {
    return line(
      "forge",
      "problem",
      "this code host kind is not wired. Only github can be checked",
      about,
    );
  }
  about.push(subject("repo", facts.repo));
  if (facts.signedIn === "unreadable") {
    return line(
      "forge",
      "problem",
      facts.notChecked
        ? "not checked because the 60 second code-host limit was reached"
        : "the code host gave no answer. Run hail config check --online",
      about,
    );
  }
  if (facts.signedIn === "no") {
    return line(
      "forge",
      "problem",
      "sign-in failed or the repository is not visible. Check the credential",
      about,
    );
  }
  const denied = facts.needs.filter((need) => facts.shown[need] === false);
  const unknown = facts.needs.filter((need) => facts.shown[need] === undefined);
  if (denied.length > 0) {
    return line(
      "forge",
      "problem",
      `sign-in works, but ${denied.join(", ")} is refused and this mode needs it`,
      about,
    );
  }
  if (unknown.length > 0) {
    return line(
      "forge",
      "warning",
      `sign-in works. This mode also needs ${unknown.join(", ")}, which the host did not show`,
      about,
    );
  }
  return line("forge", "ok", "sign-in works for the needs this mode shows", about);
}

/**
 * What a token's repository answer shows. `mergeSettings` is the contents-write
 * signal, which is stronger than a scope list that does not say which write.
 */
export function grantsFromToken(
  reach: "writes" | "reads-only" | "unproven",
  mergeSettings: boolean,
): Partial<Record<Need, boolean>> {
  if (reach === "reads-only") {
    return { read: true, post: false, push: false, merge: false, checks: false };
  }
  if (mergeSettings) return { read: true, push: true, merge: true };
  return { read: true };
}

/** What an App's permissions cover, by need. Null: the host did not say, so nothing is shown. */
export function grantsFromApp(
  uses: Readonly<Record<"read" | "post" | "git-push" | "write" | "checks", boolean>> | null,
): Partial<Record<Need, boolean>> {
  if (uses === null) return {};
  return {
    read: uses.read,
    post: uses.post,
    push: uses["git-push"],
    merge: uses.write,
    checks: uses.checks,
  };
}

/** One agent CLI, or the fact that none is configured. */
export type AgentFacts =
  | { readonly kind: "none" }
  | { readonly kind: "unprepared" }
  | {
      readonly kind: "direct" | "missing" | "no-probe" | "failed" | "no-version" | "odd";
      readonly agent: string;
    }
  | { readonly kind: "ok"; readonly agent: string; readonly version: string };

/** The agent checks. A version is included only when the caller already accepted it as plain. */
export function judgeAgents(facts: readonly AgentFacts[]): Check[] {
  if (facts.length === 0 || (facts.length === 1 && facts[0]?.kind === "none")) {
    return [line("agent", "ok", "no agent is configured for a served repository")];
  }
  return facts.filter((fact) => fact.kind !== "none").map(judgeAgent);
}

function judgeAgent(facts: Exclude<AgentFacts, { kind: "none" }>): Check {
  if (facts.kind === "unprepared") {
    return line("agent", "problem", "an agent could not be prepared. Run hail config check --here");
  }
  const about = [subject("agent", facts.agent)];
  if (facts.kind === "direct") {
    return line(
      "agent",
      "warning",
      "this agent is not a command-line program, so no CLI version was asked",
      about,
    );
  }
  if (facts.kind === "missing") {
    return line(
      "agent",
      "problem",
      "the program was not found. Install it or set its command to a full path",
      about,
    );
  }
  if (facts.kind === "no-probe") {
    return line("agent", "warning", "the adapter declares no version probe", about);
  }
  if (facts.kind === "failed") return line("agent", "problem", "the version probe failed", about);
  if (facts.kind === "no-version") {
    return line("agent", "problem", "the program was found but did not report a version", about);
  }
  if (facts.kind === "odd") {
    return line(
      "agent",
      "warning",
      "the program was found, but its version text was not plain",
      about,
    );
  }
  if (facts.kind === "ok") {
    return line("agent", "ok", `the program was found and reported ${facts.version}`, about);
  }
  return line("agent", "problem", "the version probe failed", about);
}

/** A version number: digits with dots, and what may follow without a space. */
const VERSION_NUMBER = /^v?\d+(?:\.\d+)+(?:[-+.][A-Za-z0-9._+-]*)?$/u;

/**
 * The version number a program reported, or null when there is none to quote.
 * Most programs also print their name before or after it. Only the number is
 * quoted, so nothing else of the output can reach a person or a log.
 */
export function quotedVersion(text: string): string | null {
  const words = text.split(/[\s(),]+/u);
  return words.find((word) => word.length <= 60 && VERSION_NUMBER.test(word)) ?? null;
}

/** What `events.arrival` found last for one code host that sends events to an App. */
export type EventArrivalFacts =
  | { readonly state: "unread"; readonly forgeId: string }
  | { readonly state: "missing"; readonly forgeId: string }
  | {
      readonly state: "record";
      readonly forgeId: string;
      readonly lookedAtAgeMs: number;
      readonly result: "ok" | "quiet" | "failing" | "lost";
      readonly failed: number;
      readonly lost: number;
      readonly newestGoodAt: Date | null;
    };

/** One line per code host. A judgement that nobody makes is only news while a worker should make it. */
export function judgeEventArrivals(
  facts: readonly EventArrivalFacts[],
  scheduledWorker: boolean,
): Check[] {
  return facts.flatMap((fact) => {
    const about = [subject("forge", fact.forgeId)];
    if (fact.state === "unread")
      return [
        line(
          "arrival",
          "warning",
          "it is not known whether events arrive: the code host could not be asked, or told only of events too new to judge",
          about,
        ),
      ];
    if (fact.state === "missing")
      return scheduledWorker
        ? [
            line(
              "arrival",
              "warning",
              "nobody has asked yet whether events arrive; a worker does it every 15 minutes",
              about,
            ),
          ]
        : [];
    if (fact.lookedAtAgeMs > 60 * 60_000)
      return scheduledWorker
        ? [
            line(
              "arrival",
              "warning",
              "nobody has asked for over an hour whether events arrive",
              about,
            ),
          ]
        : [];
    if (fact.result === "quiet")
      return [line("arrival", "ok", "no event in the last two hours", about)];
    if (fact.result === "failing")
      return [
        line(
          "arrival",
          "problem",
          `the last ${String(fact.failed)} events did not arrive; look at the address and the secret of the webhook, at the proxy and at hail serve. GitHub shows its tries in the settings of the App under Advanced. Hail still finds what it missed, only later`,
          about,
        ),
      ];
    if (fact.result === "lost")
      return [
        line(
          "arrival",
          "problem",
          `Hail took ${String(fact.lost)} events and has no record of them, as after a restored backup`,
          about,
        ),
      ];
    return [
      line(
        "arrival",
        "ok",
        fact.newestGoodAt === null
          ? "events arrive"
          : `events arrive; the newest at ${fact.newestGoodAt.toISOString()}`,
        about,
      ),
    ];
  });
}

/** The local clock's signed difference from the code host's Date header. */
export interface ClockSkewFacts {
  readonly forgeId: string;
  readonly differenceMs: number;
}

export function judgeClockSkew(facts: readonly ClockSkewFacts[]): Check[] {
  return facts.flatMap(({ forgeId, differenceMs }) => {
    const magnitude = Math.abs(differenceMs);
    if (magnitude <= 60_000) return [];
    const direction = differenceMs > 0 ? "ahead" : "behind";
    const severity: Level = magnitude > 5 * 60_000 ? "problem" : "warning";
    return [
      line(
        "clock",
        severity,
        `this computer's clock is ${Math.ceil(magnitude / 1000)} seconds ${direction}; signing in as an App fails from 5 minutes on. On Linux look at timedatectl`,
        [subject("forge", forgeId)],
      ),
    ];
  });
}

/** One repository's last event, or a failed read of the whole log. */
export type EventFacts =
  | { readonly state: "failed" | "no-repo" }
  | {
      readonly state: "none";
      readonly repo: string;
      readonly webhookExpected?: boolean;
      readonly pollingExpected?: boolean;
    }
  | {
      readonly state: "seen";
      readonly repo: string;
      readonly ageMs: number;
      readonly via: "webhook" | "poll" | "both";
      readonly stale: boolean;
      readonly webhookAgeMs?: number;
      readonly pollAgeMs?: number;
      readonly webhookExpected?: boolean;
      readonly pollingExpected?: boolean;
    };

/** The event checks, one per served repository. */
export function judgeEvents(facts: readonly EventFacts[]): Check[] {
  if (facts.some((fact) => fact.state === "failed")) {
    return [line("events", "problem", "the delivery log could not be read")];
  }
  if (facts.length === 0 || facts.every((fact) => fact.state === "no-repo")) {
    return [line("events", "ok", "no served repository, so no event was looked for")];
  }
  return facts
    .filter(
      (fact): fact is Exclude<EventFacts, { state: "failed" | "no-repo" }> =>
        fact.state === "none" || fact.state === "seen",
    )
    .flatMap(judgeEvent);
}

function judgeEvent(facts: Exclude<EventFacts, { state: "failed" | "no-repo" }>): Check[] {
  const about = [subject("repo", facts.repo)];
  if (facts.state === "none") {
    if (facts.webhookExpected === undefined && facts.pollingExpected === undefined) {
      return [
        line(
          "events",
          "warning",
          "no event from the code host is recorded. Check the webhook or hail poll",
          about,
        ),
      ];
    }
    const missing = [
      ...(facts.webhookExpected ? ["webhook"] : []),
      ...(facts.pollingExpected ? ["polling"] : []),
    ];
    return [
      line(
        "events",
        missing.length === 0 ? "ok" : "warning",
        missing.length === 0
          ? "no event source is enabled"
          : `no ${missing.join(" or ")} event is recorded`,
        about,
      ),
    ];
  }
  const checks: Check[] = [];
  if (facts.webhookExpected === undefined && facts.pollingExpected === undefined) {
    const via =
      facts.via === "poll" ? "polling" : facts.via === "both" ? "polling and webhooks" : "webhook";
    const age = ageOf(facts.ageMs);
    return [
      facts.stale
        ? line(
            "events",
            "warning",
            `the last event was ${age} ago, by ${via}. That is more than 7 days`,
            about,
          )
        : line("events", "ok", `the last event was ${age} ago, by ${via}`, about),
    ];
  }
  for (const [via, expected, age] of [
    ["webhook", facts.webhookExpected === true, facts.webhookAgeMs],
    ["polling", facts.pollingExpected === true, facts.pollAgeMs],
  ] as const) {
    if (!expected) continue;
    if (age === undefined) {
      checks.push(line("events", "warning", `no ${via} event is recorded`, about));
    } else if (age > EVENT_STALE_MS) {
      checks.push(
        line(
          "events",
          "warning",
          `the last ${via} event was ${ageOf(age)} ago. That is more than 7 days`,
          about,
        ),
      );
    } else {
      checks.push(line("events", "ok", `the last ${via} event was ${ageOf(age)} ago`, about));
    }
  }
  return checks.length === 0
    ? [line("events", "ok", "the last event was recorded", about)]
    : checks;
}

/** A short age. Only a number and a unit, so it can go in a sentence. */
export function ageOf(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${String(hours)} h`;
  return `${String(Math.floor(hours / 24))} d`;
}

/** How a secret file looked. A link is not followed. */
export type SecretStat =
  "owner" | "open" | "link" | "other" | "missing" | "unreadable" | "relative";

/** One secret file, or the fact that none is configured. */
export type SecretFacts =
  | { readonly state: "none" }
  | {
      readonly state: "file";
      readonly setting: string;
      readonly stat: SecretStat;
      readonly windows: boolean;
    };

/** The secret-file checks. The setting is named in `about`, never the path. */
export function judgeSecrets(facts: readonly SecretFacts[]): Check[] {
  if (facts.length === 0 || facts.every((fact) => fact.state === "none")) {
    return [line("secret", "ok", "no secret file is configured")];
  }
  return facts.filter((fact) => fact.state === "file").map(judgeSecret);
}

function judgeSecret(facts: Extract<SecretFacts, { state: "file" }>): Check {
  const about = [subject("secret", facts.setting)];
  if (facts.stat === "missing") return line("secret", "problem", "the file does not exist", about);
  if (facts.stat === "relative") {
    return line("secret", "problem", "the path is not absolute, so it was not read", about);
  }
  if (facts.stat === "link") {
    return line(
      "secret",
      "problem",
      "the path is a link and was not followed. Point the setting at the file itself",
      about,
    );
  }
  if (facts.stat === "other") return line("secret", "problem", "the path is not a file", about);
  if (facts.stat === "unreadable") {
    return line("secret", "problem", "the file could not be inspected", about);
  }
  if (facts.windows) {
    return line(
      "secret",
      "warning",
      "Unix permission bits are not this system's access list. Check that other accounts cannot read the file",
      about,
    );
  }
  if (facts.stat === "open") {
    return line(
      "secret",
      "problem",
      "the file is readable by group or others. Set its mode to 600",
      about,
    );
  }
  return line("secret", "ok", "the file is readable by its owner only", about);
}

/** What the file looked like, without following a link. `missing` and `unreadable` are failed reads. */
export function classifyStat(
  stat: "missing" | "unreadable" | { isSymbolicLink(): boolean; isFile(): boolean; mode: number },
): SecretStat {
  if (stat === "missing") return "missing";
  if (stat === "unreadable") return "unreadable";
  if (stat.isSymbolicLink()) return "link";
  if (!stat.isFile()) return "other";
  return (stat.mode & 0o077) === 0 ? "owner" : "open";
}

/** Whether a janitor has run within three cleaning intervals. */
export type JanitorFacts =
  | { readonly state: "failed" | "never" }
  | { readonly state: "seen"; readonly recent: boolean }
  | { readonly state: "hosts"; readonly checked: number; readonly late: number };

/** The janitor check. It does not name the host. */
export function judgeJanitor(facts: JanitorFacts): Check {
  if (facts.state === "failed") {
    return line("janitor", "problem", "the janitor record could not be read");
  }
  if (facts.state === "never") {
    return line(
      "janitor",
      "warning",
      "no janitor run is recorded. Run hail gc or start a worker with a workspace",
    );
  }
  if (facts.state === "hosts") {
    if (facts.late > 0) {
      return line(
        "janitor",
        "warning",
        `${String(facts.late)} of ${String(facts.checked)} live worker host(s) have not cleaned recently. Run hail gc or restart those workers`,
      );
    }
    return line(
      "janitor",
      "ok",
      `each of ${String(facts.checked)} live worker host(s) cleaned recently`,
    );
  }
  if (facts.state === "seen" && !facts.recent) {
    return line(
      "janitor",
      "warning",
      "the last janitor run is older than three cleaning intervals. Run hail gc or start a worker with a workspace",
    );
  }
  if (facts.state === "seen") {
    return line("janitor", "ok", "a janitor has run within three cleaning intervals");
  }
  return line("janitor", "problem", "the janitor record could not be read");
}

/** How many open notices the status read found. */
export type NoticeFacts =
  { readonly state: "failed" } | { readonly state: "count"; readonly open: number };

/** The notice check. It counts them and does not name a pull request. */
export function judgeNotices(facts: NoticeFacts): Check {
  if (facts.state === "failed") return line("notices", "problem", "open notices could not be read");
  if (facts.open > 0) {
    return line("notices", "warning", `${String(facts.open)} open notices. See hail status`);
  }
  return line("notices", "ok", "there are no open notices");
}

/** A check whose read threw. The error itself is dropped: its message can quote a secret. */
export function unread(id: string): Check {
  return line(id, "problem", "could not be read");
}

/** A check that needs a configuration which did not load. */
export function notChecked(id: string): Check {
  return {
    ...line(id, "problem", "not checked because the configuration did not load"),
    notChecked: true,
  };
}
