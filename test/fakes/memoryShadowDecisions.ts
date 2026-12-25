import { isDeepStrictEqual } from "node:util";

import { mayReplace } from "../../src/core/shadowDecisions.js";
import type {
  ReplaceOnly,
  ShadowDecision,
  ShadowDecisionStore,
  StoredShadowDecision,
} from "../../src/core/shadowDecisions.js";

/** In-memory {@link ShadowDecisionStore}: one row per pull request and head. */
export class MemoryShadowDecisions implements ShadowDecisionStore {
  readonly rows = new Map<string, StoredShadowDecision>();
  /** Makes every write fail. */
  broken = false;

  record(decision: ShadowDecision, at: Date, onlyReplace?: ReplaceOnly): Promise<boolean> {
    if (this.broken) return Promise.reject(new Error("the store is down"));
    const key = `${decision.threadKey}@${decision.headSha}`;
    const known = this.rows.get(key);
    if (!mayReplace(known ?? null, decision, at, onlyReplace)) return Promise.resolve(false);
    const { firstAt = at, decidedAt = at, decisions = 0, ...rest } = known ?? {};
    if (known !== undefined && isDeepStrictEqual(rest, decision)) return Promise.resolve(false);
    void decidedAt;
    this.rows.set(key, { ...decision, firstAt, decidedAt: at, decisions: decisions + 1 });
    return Promise.resolve(true);
  }

  read(threadKey: string, headSha: string): Promise<StoredShadowDecision | null> {
    return Promise.resolve(this.rows.get(`${threadKey}@${headSha}`) ?? null);
  }
}
