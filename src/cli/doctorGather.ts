/**
 * Runs the doctor's reads and turns each one into a line. A read that throws
 * becomes a problem line and nothing else escapes.
 */
import type { Check } from "./doctor.js";
import {
  configUsable,
  judgeAgents,
  judgeBackup,
  judgeBackupCopy,
  judgeConfig,
  judgeDatabase,
  judgeDisk,
  judgeEventArrivals,
  judgeEvents,
  judgeClockSkew,
  judgeForges,
  judgeJanitor,
  judgeMemory,
  judgeQuickSettings,
  judgeWork,
  judgeNotices,
  judgeSecrets,
  judgeWorker,
  notChecked,
  unread,
} from "./doctor.js";
import type {
  AgentFacts,
  ConfigFacts,
  DatabaseFacts,
  EventArrivalFacts,
  EventFacts,
  ClockSkewFacts,
  ForgeFacts,
  JanitorFacts,
  NoticeFacts,
  SecretFacts,
  SpaceFacts,
  WorkerFacts,
  BackupFacts,
  BackupCopyFacts,
  WorkFacts,
  QuickSettingsFacts,
} from "./doctor.js";
import { plainVersion } from "./buildVersion.js";

/** The reads. Each one returns a fact, or throws; a throw is one problem line. */
export interface DoctorPorts {
  config(): Promise<ConfigFacts>;
  database(): Promise<DatabaseFacts>;
  worker(): Promise<WorkerFacts>;
  disk(): Promise<SpaceFacts>;
  memory(): Promise<SpaceFacts>;
  work(): Promise<WorkFacts>;
  stuck(): Promise<Check | null>;
  quickSettings(): Promise<QuickSettingsFacts>;
  forges(): Promise<readonly ForgeFacts[]>;
  agents(): Promise<readonly AgentFacts[]>;
  events(): Promise<readonly EventFacts[]>;
  /** What `events.arrival` found last; one read of the database. */
  eventArrivals(): Promise<readonly EventArrivalFacts[]>;
  /** Known only after `forges()`, which asks the code hosts. */
  clockSkew(): Promise<readonly ClockSkewFacts[]>;
  secrets(): Promise<readonly SecretFacts[]>;
  janitor(): Promise<JanitorFacts>;
  notices(): Promise<NoticeFacts>;
  backup?(): Promise<BackupFacts>;
  backupCopy?(): Promise<BackupCopyFacts>;
}

/** Which reads to make. `--quick` is the alive checks only. */
export interface GatherOptions {
  readonly quick: boolean;
}

async function one<T>(
  id: string,
  read: () => Promise<T>,
  judge: (facts: T) => Check,
): Promise<Check> {
  try {
    return judge(await read());
  } catch {
    return unread(id);
  }
}

async function many<T>(
  id: string,
  read: () => Promise<readonly T[]>,
  judge: (facts: readonly T[]) => readonly Check[],
): Promise<readonly Check[]> {
  try {
    return judge(await read());
  } catch {
    return [unread(id)];
  }
}

/**
 * Every check, in a stable order. Reads that `--quick` skips are not called.
 * When the configuration did not load, the checks that need it say so and
 * their reads are not called.
 */
export async function gatherDoctor(ports: DoctorPorts, options: GatherOptions): Promise<Check[]> {
  const checks: Check[] = [];
  let usable = false;
  let scheduledWorkerRuns = false;
  const stuckCheck = async (): Promise<Check[]> => {
    if (!usable) return [notChecked("stuck")];
    try {
      const stuck = await ports.stuck();
      return stuck === null ? [] : [stuck];
    } catch {
      return [unread("stuck")];
    }
  };
  try {
    const config = await ports.config();
    usable = configUsable(config);
    checks.push(judgeConfig(config));
  } catch {
    checks.push(unread("config"));
  }
  checks.push(await one("database", () => ports.database(), judgeDatabase));
  try {
    const worker = await ports.worker();
    scheduledWorkerRuns = worker.running > 0 && worker.scheduled === true;
    checks.push(judgeWorker(worker, plainVersion));
  } catch {
    checks.push(unread("worker"));
  }
  if (ports.backup !== undefined) {
    const backup = await one(
      "backup",
      () => ports.backup?.() ?? Promise.resolve({ state: "unreadable" as const }),
      judgeBackup,
    );
    if (
      !options.quick ||
      backup.level !== "warning" ||
      backup.detail !== "HAIL_BACKUP_DIR is not set; nightly backups are not checked"
    )
      checks.push(backup);
  }
  if (ports.backupCopy !== undefined) {
    const copy = await one(
      "backup-copy",
      () => ports.backupCopy?.() ?? Promise.resolve({ state: "missing" as const }),
      judgeBackupCopy,
    );
    if (
      !options.quick ||
      copy.level !== "warning" ||
      copy.detail !== "no target is set; the backup has no second copy"
    )
      checks.push(copy);
  }
  const disk = usable ? await one("disk", () => ports.disk(), judgeDisk) : notChecked("disk");
  const memory = usable
    ? await one("memory", () => ports.memory(), judgeMemory)
    : notChecked("memory");
  checks.push(disk, memory);
  if (usable) {
    const judge = (facts: readonly EventArrivalFacts[]): Check[] =>
      judgeEventArrivals(facts, scheduledWorkerRuns);
    checks.push(...(await many("arrival", () => ports.eventArrivals(), judge)));
  }
  if (options.quick) {
    const work = await one("work", () => ports.work(), judgeWork);
    checks.push(work);
    checks.push(...(await stuckCheck()));
    if (work.level === "problem") {
      for (const check of [disk, memory]) {
        if (check.level === "warning" && check.detail.includes("below ")) {
          const at = checks.indexOf(check);
          checks[at] = { ...check, level: "problem" };
        }
      }
    }
    // Poll task rows record when a pass starts, not whether it completed. A
    // delivery row exists only when polling finds work, so neither can prove
    // a successful quiet poll for this quick health check.
    if (!usable) checks.push(notChecked("agents"), notChecked("writes"));
    else {
      try {
        checks.push(...judgeQuickSettings(await ports.quickSettings()));
      } catch {
        checks.push(unread("agents"), unread("writes"));
      }
    }
    return checks;
  }
  checks.push(...(await stuckCheck()));
  const rest: readonly (readonly [string, () => Promise<readonly Check[]>])[] = [
    ["forge", () => many("forge", () => ports.forges(), judgeForges)],
    ["agent", () => many("agent", () => ports.agents(), judgeAgents)],
    ["events", () => many("events", () => ports.events(), judgeEvents)],
    ["secret", () => many("secret", () => ports.secrets(), judgeSecrets)],
  ];
  for (const [id, read] of rest) {
    checks.push(...(usable ? await read() : [notChecked(id)]));
  }
  if (usable) checks.push(...(await many("clock", () => ports.clockSkew(), judgeClockSkew)));
  checks.push(await one("janitor", () => ports.janitor(), judgeJanitor));
  checks.push(await one("notices", () => ports.notices(), judgeNotices));
  return checks;
}
