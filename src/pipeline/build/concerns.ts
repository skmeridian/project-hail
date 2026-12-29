import { createHash } from "node:crypto";
import { matchesGlob } from "../aiSkip.js";
import { isDigest, sameLabel } from "./facts.js";
import type { Read } from "./facts.js";

/** Labels, paths and words the repository asks about before a build. */
export interface ConcernRules {
  readonly labels: readonly string[];
  readonly paths: readonly string[];
  readonly words: readonly string[];
}

/**
 * A maintainer approved exactly one plan. `concerns` are the `about` values
 * that plan already had. A different digest is not this approval.
 */
export interface PlanApproval {
  readonly digest: string;
  readonly concerns: readonly { readonly kind: FoundConcern["kind"]; readonly text: string }[];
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
  /** Digest of the plan this check is about. */
  readonly planDigest: Read<string>;
  /**
   * A maintainer approved exactly this plan. Unreadable is no approval, and
   * so is an approval of any other digest.
   */
  readonly approved: Read<PlanApproval | null>;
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
  /** Full concern set retained for approval storage and exact comparisons. */
  readonly concerns: readonly FoundConcern[];
  /** Bounded list for a human facing notice. */
  readonly displayConcerns: readonly FoundConcern[];
  readonly reason: string;
}

const SCAN = 1000;

const unreadConcern = (about: string, reason: string): FoundConcern => ({
  source: "rule",
  kind: "unread",
  about,
  reason,
});

/** A path pattern, matched without regard to upper and lower case. */
function matchesPath(pattern: string, file: string): boolean {
  if (pattern === "" || file === "") return false;
  return matchesGlob(pattern.toLowerCase(), file.toLowerCase());
}

function cleanDigest(value: string): boolean {
  return isDigest(value) && value.length <= 200 && !/[\r\n]/u.test(value);
}

/**
 * The concerns an approval of exactly this plan already named, or null when
 * there is no such approval. Unreadable is null.
 */
function approvedConcerns(facts: ConcernFacts): PlanApproval["concerns"] | null {
  if (!facts.approved.ok || facts.approved.value === null || !facts.planDigest.ok) return null;
  const { digest, concerns } = facts.approved.value;
  if (!cleanDigest(facts.planDigest.value) || !cleanDigest(digest)) return null;
  if (facts.planDigest.value !== digest) return null;
  return concerns.filter(({ text, kind }) => {
    if (kind === "unread" || text === "" || text !== text.trim() || /[\r\n]/u.test(text))
      return false;
    if (text.length <= 200) return true;
    return kind === "path" && /^sha256:[0-9a-f]{64}$/u.test(text);
  });
}

/** Stable storage representation; long paths are hashed to fit the record. */
export function storedConcern(item: FoundConcern): PlanApproval["concerns"][number] {
  const text =
    item.kind === "path" && item.about.length > 200
      ? `sha256:${createHash("sha256").update(item.about.toLowerCase(), "utf8").digest("hex")}`
      : item.about;
  return { kind: item.kind, text };
}

function alreadyHad(concerns: PlanApproval["concerns"], item: FoundConcern): boolean {
  return (
    item.kind !== "unread" &&
    concerns.some(
      (saved) =>
        saved.kind === item.kind &&
        (saved.text.toLowerCase() === item.about.toLowerCase() ||
          (item.kind === "path" && saved.text === storedConcern(item).text)),
    )
  );
}

/** A word or phrase as itself, not as part of a longer word. */
function mentions(body: string, word: string): boolean {
  const needle = word.trim();
  if (needle === "" || needle.length > 200) return false;
  const escaped = needle.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(body);
}

function keep(found: FoundConcern[], item: FoundConcern): void {
  found.push(item);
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
 * cannot remove a rule. On a plan, concerns a maintainer approved with exactly
 * this plan are clear. After a build, only a concern that approval did not
 * already name holds the pull request. Unreadable approval is no approval.
 * Paths are matched without regard to case. Nothing calls this yet.
 */
export function concerns(rules: ConcernRules, facts: ConcernFacts): ConcernRuling {
  const approval = approvedConcerns(facts);
  const found: FoundConcern[] = [];
  const labels = facts.labels.ok ? facts.labels.value : null;
  const paths = facts.paths.ok ? facts.paths.value : null;
  const text = facts.text.ok ? facts.text.value : null;

  if (rules.labels.length > 0 && labels === null) {
    keep(found, unreadConcern("labels", "The labels could not be read."));
  }
  if (rules.paths.length > 0 && paths === null) {
    keep(found, unreadConcern("paths", "The paths could not be read."));
  }
  if (rules.words.length > 0 && text === null) {
    keep(found, unreadConcern("words", "The text could not be read."));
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
    if (cut) keep(found, unreadConcern("labels", "Not every label could be checked."));
  }

  if (paths !== null) {
    const seen = new Set<string>();
    const cut = scan(paths, (file) => {
      const key = file.toLowerCase();
      if (seen.has(key)) return;
      if (!rules.paths.some((pattern) => matchesPath(pattern, file))) return;
      seen.add(key);
      keep(found, {
        source: "rule",
        kind: "path",
        about: file,
        reason: "It touches a path the repository asks about first.",
      });
    });
    if (cut) keep(found, unreadConcern("paths", "Not every path could be checked."));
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
    keep(found, unreadConcern("added", "The agent's own questions could not be read."));
  } else {
    const cut = scan(facts.added.value, (question) => {
      const about = question.trim();
      if (about === "" || about.length > 200 || /[\r\n]/u.test(question)) {
        keep(found, unreadConcern("added", "An added question could not be read."));
        return;
      }
      keep(found, {
        source: "agent",
        kind: "question",
        about,
        reason: "The agent added a question.",
      });
    });
    if (cut) keep(found, unreadConcern("added", "Not every added question could be checked."));
  }

  const pendingAll =
    approval === null ? found : found.filter((item) => !alreadyHad(approval, item));
  const pending = pendingAll;
  const shown = pending.map((item) =>
    item.about.length > 120 ? { ...item, about: `${item.about.slice(0, 117)}…` } : item,
  );
  const displayConcerns =
    shown.length > 32
      ? [
          ...shown.slice(0, 31),
          unreadConcern("more", "More concerns match; the full list is stored separately."),
        ]
      : shown;
  if (pending.length === 0) {
    if (approval === null) {
      return {
        outcome: "clear",
        concerns: [],
        displayConcerns: [],
        reason: "Nothing here needs a question first.",
      };
    }
    const reason =
      facts.when === "plan"
        ? "A maintainer approved this plan, so the concerns are clear."
        : "The approved plan already had these concerns, so nothing new holds the pull request.";
    return { outcome: "clear", concerns: [], displayConcerns: [], reason };
  }
  if (facts.when === "built") {
    const reason =
      approval === null
        ? "A concern remains, so the pull request is created held."
        : "A concern the approved plan did not already have remains, so the pull request is created held.";
    return { outcome: "held", concerns: pending, displayConcerns, reason };
  }
  const missed = pending.find((concern) => concern.kind === "unread");
  return {
    outcome: "question",
    concerns: pending,
    displayConcerns,
    reason: missed?.reason ?? "A concern comes first, so this is a question.",
  };
}
