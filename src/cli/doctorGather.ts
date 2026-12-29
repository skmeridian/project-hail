/**
 * Runs the doctor's reads and turns each one into a line. A read that throws
 * becomes a problem line and nothing else escapes.
 */
import type { Check } from "./doctor.js";
import {
  configUsable,
  judgeAgents,
  judgeBackup,
  judgeConfig,
  judgeDatabase,
  judgeDisk,
  judgeEvents,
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
  EventFacts,
  ForgeFacts,
  JanitorFacts,
  NoticeFacts,
  SecretFacts,
  SpaceFacts,
  WorkerFacts,
  BackupFacts,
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
  quickSettings(): Promise<QuickSettingsFacts>;
  forges(): Promise<readonly ForgeFacts[]>;
  agents(): Promise<readonly AgentFacts[]>;
  events(): Promise<readonly EventFacts[]>;
  secrets(): Promise<readonly SecretFacts[]>;
  janitor(): Promise<JanitorFacts>;
  notices(): Promise<NoticeFacts>;
  backup?(): Promise<BackupFacts>;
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
  try {
    const config = await ports.config();
    usable = configUsable(config);
    checks.push(judgeConfig(config));
  } catch {
    checks.push(unread("config"));
  }
  checks.push(await one("database", () => ports.database(), judgeDatabase));
  checks.push(
    await one(
      "worker",
      () => ports.worker(),
      (facts) => judgeWorker(facts, plainVersion),
    ),
  );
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
  const disk = usable ? await one("disk", () => ports.disk(), judgeDisk) : notChecked("disk");
  const memory = usable
    ? await one("memory", () => ports.memory(), judgeMemory)
    : notChecked("memory");
  checks.push(disk, memory);
  if (options.quick) {
    const work = await one("work", () => ports.work(), judgeWork);
    checks.push(work);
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
  const rest: readonly (readonly [string, () => Promise<readonly Check[]>])[] = [
    ["forge", () => many("forge", () => ports.forges(), judgeForges)],
    ["agent", () => many("agent", () => ports.agents(), judgeAgents)],
    ["events", () => many("events", () => ports.events(), judgeEvents)],
    ["secret", () => many("secret", () => ports.secrets(), judgeSecrets)],
  ];
  for (const [id, read] of rest) {
    checks.push(...(usable ? await read() : [notChecked(id)]));
  }
  checks.push(await one("janitor", () => ports.janitor(), judgeJanitor));
  checks.push(await one("notices", () => ports.notices(), judgeNotices));
  return checks;
}
