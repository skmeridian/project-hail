import { atMillis, maintains, sameLabel } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";

/** A label on an issue, and who applied it. */
export interface AppliedLabel {
  readonly name: string;
  readonly appliedBy: Read<AccountRole>;
}

/**
 * Another issue this one waits for. `open` means it still blocks: for a split,
 * the host keeps the previous part open until its pull request has merged.
 */
export interface WaitFor {
  readonly number: number;
  /**
   * Whether that issue is still open. Used only when `merged` was not read.
   * A part waits for the merge, which the host passes from its own rows.
   */
  readonly open: Read<boolean>;
  /** Whether its pull request has merged, from our own rows. */
  readonly merged?: Read<boolean>;
  /** It failed, or it was closed without a merge. The rest then stops. */
  readonly failed?: Read<boolean>;
}

/** A person's place for one issue. A later website writes it. It is not built. */
export type ManualOrder =
  | { readonly kind: "next" }
  | { readonly kind: "not now" }
  | { readonly kind: "position"; readonly at: number };

/** How labels rank issues after the manual order. Names are the configured ones. */
export interface BuildOrder {
  /** Comes before every priority label. Omitted: no top label. */
  readonly topLabel?: string;
  /** Highest first. */
  readonly priorityLabels: readonly string[];
  /** Comes after the priority labels and before the rest. */
  readonly bugLabel: string;
}

/** One opted-in issue, as the host read it. */
export interface RankItem {
  readonly number: number;
  /** When a maintainer set the build label. */
  readonly optedInAt: Read<string>;
  /** The labels on the issue. Unreadable: no label counts. */
  readonly labels: Read<readonly AppliedLabel[]>;
  readonly manual?: ManualOrder;
  readonly waitsFor?: WaitFor;
  /**
   * Why the issue is held or waiting, or null when it is not. A held issue
   * is not startable and does not block the issues behind it.
   */
  readonly held?: Read<string | null>;
}

/** One issue in the order a person can read. */
export interface Ranked {
  readonly number: number;
  /** 1 is first. Issues that cannot start still have a place, after the ones that can. */
  readonly place: number;
  readonly startable: boolean;
  /** True when this issue stops the rest of a split. The host posts one notice. */
  readonly stops: boolean;
  /** Plain words. No title and no label text that the configuration did not name. */
  readonly reason: string;
}

type ManualRead = "next" | "position" | "none" | "not now" | "unread";

interface RankKey {
  readonly manual: number;
  readonly at: number;
  readonly top: number;
  readonly priority: number;
  readonly bug: number;
  readonly waited: number;
  readonly number: number;
  readonly index: number;
}

interface Row {
  readonly item: RankItem;
  readonly index: number;
  readonly reason: string;
  readonly stops: boolean;
  readonly key: RankKey | null;
}

const issueNumber = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

function readManual(manual: ManualOrder | undefined): ManualRead {
  if (manual === undefined) return "none";
  if (manual.kind === "next") return "next";
  if (manual.kind === "not now") return "not now";
  if (manual.kind === "position") return Number.isSafeInteger(manual.at) ? "position" : "unread";
  return "unread";
}

/** A label counts only when a maintainer applied it. An unreadable one does not. */
function hasLabel(item: RankItem, name: string): boolean {
  if (!item.labels.ok) return false;
  return item.labels.value.some(
    (label) =>
      sameLabel(label.name, name) && label.appliedBy.ok && maintains(label.appliedBy.value),
  );
}

function priorityName(item: RankItem, names: readonly string[]): string | null {
  for (const name of names) if (hasLabel(item, name)) return name;
  return null;
}

/**
 * Issues whose wait goes in a circle. An edge exists only when the waited-for
 * issue is one of these and is known to be open. The first item of a number
 * supplies that edge. The walk is bounded, so a circle cannot hang.
 */
function cycleNumbers(items: readonly RankItem[]): ReadonlySet<number> {
  const present = new Set<number>();
  for (const item of items) if (issueNumber(item.number)) present.add(item.number);
  const edge = new Map<number, number>();
  const claimed = new Set<number>();
  for (const item of items) {
    if (!issueNumber(item.number) || claimed.has(item.number)) continue;
    claimed.add(item.number);
    const wait = item.waitsFor;
    if (wait === undefined || !issueNumber(wait.number)) continue;
    if (!present.has(wait.number) || !blocksCycle(wait)) continue;
    edge.set(item.number, wait.number);
  }
  const cycled = new Set<number>();
  const state = new Map<number, "seen" | "done">();
  for (const start of edge.keys()) {
    if (state.has(start)) continue;
    const stack: number[] = [];
    let hops = 0;
    let current: number | undefined = start;
    while (current !== undefined && hops <= edge.size + 1) {
      hops += 1;
      const mark = state.get(current);
      if (mark === "done") break;
      if (mark === "seen") {
        const at = stack.indexOf(current);
        for (const member of at < 0 ? [current] : stack.slice(at)) cycled.add(member);
        break;
      }
      state.set(current, "seen");
      stack.push(current);
      current = edge.get(current);
    }
    for (const member of stack) state.set(member, "done");
  }
  return cycled;
}

/** An edge in a wait circle. A failed part is a stop, not a wait. */
function blocksCycle(wait: WaitFor): boolean {
  const failed = wait.failed;
  if (failed !== undefined && failed.ok && failed.value) return false;
  const merged = wait.merged;
  if (merged !== undefined) return merged.ok && !merged.value;
  return wait.open.ok && wait.open.value;
}

function waitReason(
  item: RankItem,
  cycled: ReadonlySet<number>,
): { readonly text: string; readonly stops: boolean } | null {
  const wait = item.waitsFor;
  if (wait === undefined) return null;
  if (!issueNumber(wait.number))
    return { text: "What it waits for could not be read.", stops: false };
  const named = String(wait.number);
  if (issueNumber(item.number) && cycled.has(item.number)) {
    return { text: `It waits for issue ${named}, and that wait goes in a circle.`, stops: false };
  }
  if (wait.failed !== undefined) {
    if (!wait.failed.ok) return { text: `Issue ${named} could not be read.`, stops: false };
    if (wait.failed.value) {
      return {
        text: `Issue ${named} failed or was closed without a merge, so the rest stops.`,
        stops: true,
      };
    }
  }
  if (wait.merged !== undefined) {
    if (!wait.merged.ok) return { text: `Issue ${named} could not be read.`, stops: false };
    if (!wait.merged.value) {
      return {
        text: `It waits for the pull request of issue ${named} to merge, and it does not block the issues behind it.`,
        stops: false,
      };
    }
    return null;
  }
  if (!wait.open.ok)
    return { text: `It waits for issue ${named}, which could not be read.`, stops: false };
  if (wait.open.value)
    return { text: `It waits for issue ${named}, which is still open.`, stops: false };
  return null;
}

/** A held issue carries its reason and is not startable. A bad reason is unreadable. */
function heldBlock(held: Read<string | null> | undefined): string | null {
  if (held === undefined) return null;
  if (!held.ok) return "Whether it is held could not be read.";
  if (held.value === null) return null;
  const text = held.value;
  if (text === "" || text !== text.trim() || text.length > 200 || /[\r\n]/u.test(text)) {
    return "Whether it is held could not be read.";
  }
  return text.endsWith(".") ? text : `${text}.`;
}

function blocksOf(
  item: RankItem,
  cycled: ReadonlySet<number>,
): { readonly blocks: string[]; readonly stops: boolean } {
  const blocks: string[] = [];
  let stops = false;
  if (!issueNumber(item.number)) blocks.push("The issue number is not usable.");
  if (!item.optedInAt.ok || atMillis(item.optedInAt.value) === null) {
    blocks.push("When it was opted in could not be read.");
  }
  const manual = readManual(item.manual);
  if (manual === "unread") blocks.push("The manual order could not be read.");
  if (manual === "not now") blocks.push("A person marked it not now.");
  const wait = waitReason(item, cycled);
  if (wait !== null) {
    blocks.push(wait.text);
    stops = wait.stops;
  }
  const held = heldBlock(item.held);
  if (held !== null) blocks.push(held);
  return { blocks, stops };
}

function joinClauses(bits: readonly string[]): string {
  if (bits.length < 2) return `${bits[0] ?? ""}.`;
  const last = bits[bits.length - 1];
  return `${bits.slice(0, -1).join(", ")}, and ${last ?? ""}.`;
}

function startReason(item: RankItem, order: BuildOrder, waited: number): string {
  const bits: string[] = [];
  const manual = readManual(item.manual);
  if (manual === "next") bits.push("It is marked next");
  else if (manual === "position" && item.manual?.kind === "position") {
    bits.push(`It is at position ${String(item.manual.at)}`);
  } else bits.push("It has no manual place");
  if (order.topLabel !== undefined) {
    bits.push(hasLabel(item, order.topLabel) ? "it has the top label" : "it has no top label");
  }
  const priority = priorityName(item, order.priorityLabels);
  bits.push(priority === null ? "it has no priority label" : `it has priority ${priority}`);
  bits.push(hasLabel(item, order.bugLabel) ? "it has the bug label" : "it has no bug label");
  bits.push(`it was opted in at ${new Date(waited).toISOString()}`);
  return joinClauses(bits);
}

function rankKey(item: RankItem, index: number, order: BuildOrder, waited: number): RankKey {
  const manual = readManual(item.manual);
  const priority = priorityName(item, order.priorityLabels);
  return {
    manual: manual === "next" ? 0 : manual === "position" ? 1 : 2,
    at: manual === "position" && item.manual?.kind === "position" ? item.manual.at : 0,
    top: order.topLabel !== undefined && hasLabel(item, order.topLabel) ? 0 : 1,
    priority:
      priority === null ? order.priorityLabels.length : order.priorityLabels.indexOf(priority),
    bug: hasLabel(item, order.bugLabel) ? 0 : 1,
    waited,
    number: item.number,
    index,
  };
}

const before = (left: RankKey, right: RankKey): number => {
  const fields = ["manual", "at", "top", "priority", "bug", "waited", "number", "index"] as const;
  for (const field of fields) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1;
  }
  return 0;
};

/**
 * Orders every item. A person's mark comes first, then the top label, then
 * the priority labels, then a bug, then the longest wait, then the issue
 * number. An issue that waits for another open issue, or for a part to
 * merge, cannot start. A held issue and a part that failed cannot start
 * either, and neither blocks the issues behind it. Nothing
 * calls this yet.
 */
export function rankBuilds(items: readonly RankItem[], order: BuildOrder): readonly Ranked[] {
  const cycled = cycleNumbers(items);
  const rows: Row[] = items.map((item, index) => {
    const { blocks, stops } = blocksOf(item, cycled);
    if (blocks.length > 0) return { item, index, reason: blocks.join(" "), stops, key: null };
    const waited = atMillis(item.optedInAt.ok ? item.optedInAt.value : "");
    return {
      item,
      index,
      reason: startReason(item, order, waited ?? 0),
      stops: false,
      key: rankKey(item, index, order, waited ?? 0),
    };
  });
  const startable = rows.filter((row) => row.key !== null);
  const blocked = rows.filter((row) => row.key === null);
  startable.sort((left, right) =>
    left.key !== null && right.key !== null ? before(left.key, right.key) : 0,
  );
  blocked.sort((left, right) => {
    const leftNumber = issueNumber(left.item.number) ? left.item.number : Number.MAX_SAFE_INTEGER;
    const rightNumber = issueNumber(right.item.number)
      ? right.item.number
      : Number.MAX_SAFE_INTEGER;
    return leftNumber - rightNumber || left.index - right.index;
  });
  return [...startable, ...blocked].map((row, index) => ({
    number: row.item.number,
    place: index + 1,
    startable: row.key !== null,
    stops: row.stops,
    reason: row.reason,
  }));
}
