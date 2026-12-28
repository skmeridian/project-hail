import { matchesGlob } from "../aiSkip.js";
import { sameLabel } from "./facts.js";
import type { Read } from "./facts.js";

/** Labels, paths and words the repository asks about before a build. */
export interface ConcernRules {
  readonly labels: readonly string[];
  readonly paths: readonly string[];
  readonly words: readonly string[];
}

/** Where the check runs, and what the host read there. */
export interface ConcernFacts {
  /** `plan`: a concern is a question. `built`: the pull request is created held. */
  readonly when: "plan" | "built";
  readonly labels: Read<readonly string[]>;
  readonly paths: Read<readonly string[]>;
  /** Title, body and plan, for the configured words. Not published. */
  readonly text: Read<string>;
  /** Questions the agent added. They are kept. They remove nothing. */
  readonly added: Read<readonly string[]>;
}

/** One concern. A rule comes before an added question. */
export interface FoundConcern {
  readonly source: "rule" | "agent";
  readonly kind: "label" | "path" | "word" | "question" | "unread";
  /** The label, path, word or question, when it can be named. */
  readonly about: string;
  readonly reason: string;
}

/** What the host does with the concerns. Clear means there were none. */
export interface ConcernRuling {
  readonly outcome: "clear" | "question" | "held";
  readonly concerns: readonly FoundConcern[];
  readonly reason: string;
}

const SCAN = 1000;
const CAP = 32;

const unread = (about: string, reason: string): FoundConcern => ({
  source: "rule",
  kind: "unread",
  about,
  reason,
});

/** A word or phrase as itself, not as part of a longer word. */
function mentions(body: string, word: string): boolean {
  const needle = word.trim();
  if (needle === "" || needle.length > 200) return false;
  const escaped = needle.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(body);
}

function keep(found: FoundConcern[], item: FoundConcern): void {
  if (found.length < CAP) {
    found.push(item);
    return;
  }
  if (found.some((concern) => concern.about === "more")) return;
  found.push(unread("more", "More concerns match than this list holds."));
}

function scan<T>(items: readonly T[], take: (item: T) => void): boolean {
  const count = Math.min(items.length, SCAN);
  for (let index = 0; index < count; index += 1) {
    const item = items[index];
    if (item !== undefined) take(item);
  }
  return items.length > SCAN;
}

/**
 * Concerns from the rules first, then any question the agent added. The agent
 * cannot remove a rule. On a plan the result is a question. After a build the
 * pull request is created held. Nothing calls this yet.
 */
export function concerns(rules: ConcernRules, facts: ConcernFacts): ConcernRuling {
  const found: FoundConcern[] = [];
  const labels = facts.labels.ok ? facts.labels.value : null;
  const paths = facts.paths.ok ? facts.paths.value : null;
  const text = facts.text.ok ? facts.text.value : null;

  if (rules.labels.length > 0 && labels === null) {
    keep(found, unread("labels", "The labels could not be read."));
  }
  if (rules.paths.length > 0 && paths === null) {
    keep(found, unread("paths", "The paths could not be read."));
  }
  if (rules.words.length > 0 && text === null) {
    keep(found, unread("words", "The text could not be read."));
  }

  if (labels !== null) {
    const seen = new Set<string>();
    const cut = scan(labels, (name) => {
      const key = name.toLowerCase();
      if (seen.has(key)) return;
      if (!rules.labels.some((wanted) => sameLabel(name, wanted))) return;
      seen.add(key);
      keep(found, {
        source: "rule",
        kind: "label",
        about: name,
        reason: "The issue has a label the repository asks about first.",
      });
    });
    if (cut) keep(found, unread("labels", "Not every label could be checked."));
  }

  if (paths !== null) {
    const seen = new Set<string>();
    const cut = scan(paths, (file) => {
      if (seen.has(file)) return;
      if (!rules.paths.some((pattern) => pattern !== "" && matchesGlob(pattern, file))) return;
      seen.add(file);
      keep(found, {
        source: "rule",
        kind: "path",
        about: file,
        reason: "It touches a path the repository asks about first.",
      });
    });
    if (cut) keep(found, unread("paths", "Not every path could be checked."));
  }

  if (text !== null) {
    for (const word of rules.words) {
      if (!mentions(text, word)) continue;
      keep(found, {
        source: "rule",
        kind: "word",
        about: word.trim(),
        reason: "The text has a word the repository asks about first.",
      });
    }
  }

  if (!facts.added.ok) {
    keep(found, unread("added", "The agent's own questions could not be read."));
  } else {
    const cut = scan(facts.added.value, (question) => {
      const about = question.trim();
      if (about === "" || about.length > 200 || /[\r\n]/u.test(question)) {
        keep(found, unread("added", "An added question could not be read."));
        return;
      }
      keep(found, {
        source: "agent",
        kind: "question",
        about,
        reason: "The agent added a question.",
      });
    });
    if (cut) keep(found, unread("added", "Not every added question could be checked."));
  }

  if (found.length === 0) {
    return { outcome: "clear", concerns: found, reason: "Nothing here needs a question first." };
  }
  if (facts.when === "built") {
    return {
      outcome: "held",
      concerns: found,
      reason: "A concern remains, so the pull request is created held.",
    };
  }
  const missed = found.find((concern) => concern.kind === "unread");
  return {
    outcome: "question",
    concerns: found,
    reason: missed?.reason ?? "A concern comes first, so this is a question.",
  };
}
