import type {
  Actor,
  CodeHost,
  Comment,
  EditState,
  ForgeIdentity,
  PrRef,
  Review,
  ReviewThread,
  Target,
} from "../../src/forge/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import type { WriteMode } from "../../src/forge/writeGuard.js";
import { createSummonContext } from "../../src/reviewers/summonContext.js";
import type { ReviewerAccount } from "../../src/reviewers/shared.js";
import { MemoryLogger } from "../fakes/logger.js";
import type {
  PrActivity,
  ReviewerPolicy,
  SummonContext,
  SummonReceipt,
  SummonRecord,
  SummonRecordState,
} from "../../src/reviewers/types.js";

/**
 * In-memory `SummonRecord`: what the host keeps in the effect store for one
 * summon. `failOn` makes that call reject once, to model a lost store.
 */
export class MemorySummonRecord implements SummonRecord {
  state: SummonRecordState | null = null;
  readonly calls: string[] = [];
  failOn: "read" | "begin" | "noteAbsent" | "confirm" | null = null;

  constructor(private readonly taken: readonly string[] = []) {}

  private step(name: "read" | "begin" | "noteAbsent" | "confirm"): void {
    this.calls.push(name);
    if (this.failOn === name) {
      this.failOn = null;
      throw new Error(`summon record ${name} failed`);
    }
  }

  read(): Promise<SummonRecordState | null> {
    try {
      this.step("read");
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return Promise.resolve(this.state);
  }

  begin(at: Date): Promise<void> {
    try {
      this.step("begin");
    } catch (err) {
      return Promise.reject(err as Error);
    }
    if (this.state === null) {
      this.state = { state: "attempted", since: at.toISOString(), taken: this.taken };
    }
    return Promise.resolve();
  }

  noteAbsent(at: Date | null): Promise<void> {
    try {
      this.step("noteAbsent");
    } catch (err) {
      return Promise.reject(err as Error);
    }
    if (this.state?.state === "attempted") {
      const { since, taken, absentSince } = this.state;
      const kept = at === null ? undefined : (absentSince ?? at.toISOString());
      this.state = {
        state: "attempted",
        since,
        taken,
        ...(kept === undefined ? {} : { absentSince: kept }),
      };
    }
    return Promise.resolve();
  }

  confirm(commentId: string): Promise<void> {
    try {
      this.step("confirm");
    } catch (err) {
      return Promise.reject(err as Error);
    }
    this.state = { state: "posted", commentId };
    return Promise.resolve();
  }
}

/** Invented commits. */
export const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const OLD = "0f9e8d7c6b5a41302f1e0d9c8b7a69584736251f";

/** Minutes after an invented epoch, as ISO text. */
export function at(minutes: number): string {
  return new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + minutes * 60_000).toISOString();
}

/** Invented accounts: login to stable id and account kind. A login not listed here has no id. */
const KNOWN: Readonly<Record<string, { id: string; isBot: boolean }>> = {
  "review-helper[bot]": { id: "9001", isBot: true },
  "hail-bot[bot]": { id: "9000", isBot: true },
  alice: { id: "101", isBot: false },
  bob: { id: "102", isBot: false },
  carol: { id: "103", isBot: false },
  mallory: { id: "666", isBot: false },
};

/** The actor the forge would report for an invented login. */
export function actor(login: string): Actor {
  const known = KNOWN[login];
  return known === undefined ? { login } : { login, id: known.id, isBot: known.isBot };
}

/** The configuration entry for an invented login. */
export function account(login: string): ReviewerAccount {
  const known = KNOWN[login];
  if (known === undefined) throw new Error(`no invented account "${login}"`);
  return { id: known.id, login, bot: known.isBot };
}

let seq = 0;
const nextId = (): string => String(++seq);

/** A comment as GitHub reports it: `updated` is when its own author changed it, if they did. */
export function comment(login: string, body: string, minute: number, updated?: number): Comment {
  return {
    id: nextId(),
    author: actor(login),
    body,
    createdAt: at(minute),
    updatedAt: at(updated ?? minute),
    edited: updated !== undefined,
    lastEditor: updated === undefined ? null : actor(login),
  };
}

export function review(
  login: string,
  state: Review["state"],
  minute: number,
  extra: { body?: string; commit?: string } & EditState = {},
): Review & EditState {
  return {
    id: nextId(),
    author: actor(login),
    state,
    body: extra.body ?? "",
    submittedAt: at(minute),
    edited: extra.edited ?? false,
    ...(extra.lastEditor === undefined ? {} : { lastEditor: extra.lastEditor }),
    ...(extra.minimized === undefined ? {} : { minimized: extra.minimized }),
    ...(extra.commit === undefined ? {} : { commit: extra.commit }),
  };
}

export function thread(
  login: string,
  body: string,
  extra: Partial<ReviewThread> = {},
): ReviewThread {
  return {
    id: nextId(),
    resolved: false,
    path: "src/widget.ts",
    line: 12,
    author: actor(login),
    body,
    createdAt: at(1),
    replies: [],
    ...extra,
  };
}

export function activity(parts: Partial<PrActivity> = {}): PrActivity {
  return {
    head: HEAD,
    comments: [],
    reviews: [],
    threads: [],
    checks: [],
    requestedReviewers: [],
    ...parts,
  };
}

export function policy(overrides: Partial<ReviewerPolicy> = {}): ReviewerPolicy {
  return {
    maxSummonsPerHead: 3,
    silenceMinutes: 20,
    summonIdentity: "bot",
    autoReviewsOnPush: false,
    allowTimeBoundApproval: false,
    ...overrides,
  };
}

export function receipt(minute: number, attempt = 1, head: string = HEAD): SummonReceipt {
  return { head, attempt, at: at(minute) };
}

/** What {@link recordingContext} varies besides the attempt and the own comments. */
export interface RecordingOptions {
  readonly head?: string;
  /** The injected time of the summon. Defaults to minute 0. */
  readonly now?: Date;
  /** The stored record, to summon again over the same one. Defaults to a new one. */
  readonly record?: MemorySummonRecord;
  /** The id the forge answers a posted comment with; a function of the call number. */
  readonly postedId?: (call: number) => string;
  /** Replaces the read of Hail's own comments, to model a read that fails. */
  readonly listOwnComments?: () => Promise<readonly Comment[]>;
  /** The write mode of the guarded host behind the context. Defaults to `live`. */
  readonly mode?: WriteMode;
}

/**
 * A summon context that records what the reviewer asked the host to do. It
 * is built the only way a reviewer accepts: by `createSummonContext` over a
 * write-guarded host. The host here is a stub with just the two writes a
 * summon can make.
 */
export function recordingContext(
  attempt = 1,
  own: readonly Comment[] = [],
  options: RecordingOptions = {},
): {
  context: SummonContext;
  calls: { kind: "comment" | "request"; value: string; as?: ForgeIdentity }[];
  record: MemorySummonRecord;
  log: MemoryLogger;
} {
  const record = options.record ?? new MemorySummonRecord();
  const calls: { kind: "comment" | "request"; value: string; as?: ForgeIdentity }[] = [];
  const postedId = options.postedId ?? ((call: number): string => `posted-${String(call)}`);
  const stub = {
    kind: "fake",
    forgeId: "main",
    instance: "https://forge.example",
    capabilities: {},
    comments: {
      post(_target: Target, body: string, as?: { as?: ForgeIdentity }): Promise<Comment> {
        calls.push({
          kind: "comment",
          value: body,
          ...(as?.as === undefined ? {} : { as: as.as }),
        });
        return Promise.resolve({
          id: postedId(calls.length),
          author: { login: "hail-bot[bot]" },
          body,
          createdAt: at(0),
        });
      },
    },
    reviews: {
      requestReview(_pr: PrRef, logins: readonly string[]): Promise<void> {
        calls.push({ kind: "request", value: logins.join(",") });
        return Promise.resolve();
      },
    },
  } as unknown as CodeHost;
  const log = new MemoryLogger();
  const host = guardWrites(stub, () => options.mode ?? "live", { log });
  const context = createSummonContext(host, {
    pr: { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 },
    head: options.head ?? HEAD,
    attempt,
    now: options.now ?? new Date(at(0)),
    markerNamespace: "hail",
    listOwnComments: options.listOwnComments ?? (() => Promise.resolve(own)),
    summonRecord: record,
    outbound: (body) => body,
  });
  return { context, calls, record, log };
}
