import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { CommandWords } from "../../core/status.js";
import type { IssueCommandWords } from "../../core/issueStatus.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT } from "../../pipeline/handlers/common.js";
import { FIX_PUSH_EFFECT } from "../../pipeline/handlers/fixPush.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { ON_REFUSED_EFFECT } from "../../pipeline/handlers/refusedOn.js";
import { MERGE_LINE_EFFECT } from "../../pipeline/ordering/line.js";
import type { StatusEffects } from "../../core/statusRead.js";

/** The effects whose recorded outcomes contribute to a status read. */
export const STATUS_EFFECTS: StatusEffects = {
  terminal: TERMINAL_NOTICE_EFFECT,
  merge: MERGE_EFFECT,
  fixPush: FIX_PUSH_EFFECT,
  shadowFlag: SHADOW_EFFECT_FLAG,
  onRefused: ON_REFUSED_EFFECT,
  line: MERGE_LINE_EFFECT,
};

/** Command words used in the status view, matching `hail status`. */
export function statusWords(config: HailConfig): {
  readonly words: (repo: string) => CommandWords | null;
  readonly issueWords: (repo: string) => IssueCommandWords | null;
} {
  return {
    words: (repo) => {
      const own = configFor(config, repo);
      if (own === undefined || own === null) return null;
      const { retry, extend, unhold, clear_review: clearReview } = own.commands;
      return { retry, extend, unhold, clearReview, on: own.consent.on };
    },
    issueWords: (repo) => {
      const own = configFor(config, repo);
      return own === undefined || own === null
        ? null
        : { answer: own.commands.answer, approve: own.commands.approve };
    },
  };
}
