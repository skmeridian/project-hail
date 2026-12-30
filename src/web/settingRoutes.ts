/** The addresses where people change settings. No platform objects. */
import { randomUUID } from "node:crypto";

import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { siteSetting } from "../util/siteSettingList.js";
import type { UseOnce } from "./appSignin.js";
import { messageOf, readDraft, writeDraft } from "./changeDraft.js";
import type { Draft } from "./changeDraft.js";
import { isMessageText, signMessage } from "./changeMessage.js";
import type { ChangeEntry, OrderEntry } from "./changeMessage.js";
import { changePage } from "./changePage.js";
import { whole } from "./pageParts.js";
import { isOver, movePage, orderedEntry, placeForm, placeWords, readPlace } from "./placePage.js";
import { factOf, readForm, settingForm } from "./settingForm.js";
import { settingsPage } from "./settingsPage.js";
import { historyPage } from "./historyPage.js";
import { pastChanges, undoOf } from "./changeHistory.js";
import type { KeptRow } from "./changeHistory.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import type { SiteFacts } from "./wire.js";

/** Each address with the methods it takes. */
export const SETTING_ROUTES: ReadonlyMap<string, readonly string[]> = new Map([
  ["/settings", ["GET", "HEAD"]],
  ["/settings/history", ["GET", "HEAD"]],
  ["/settings/change", ["GET", "HEAD"]],
  ["/settings/place", ["GET", "HEAD", "POST"]],
  ["/settings/preview", ["POST"]],
  ["/settings/confirm", ["POST"]],
  ["/settings/undo", ["POST"]],
]);
/** The largest body that any of them takes. */
export const SETTING_MAX_BYTES = 32 * 1024;

/** A change as the site keeps it until Hail fetches it. `before`: what the person saw, as JSON. */
export interface KeptChange {
  readonly id: string;
  readonly account: string;
  readonly at: Date;
  readonly raw: string;
  readonly signature: string;
  readonly before: string;
}
/** `full`: too many wait for Hail. `too-many`: this account asked too often. */
export type KeepResult = "kept" | "full" | "too-many";

export interface SettingCall {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array | undefined;
  readonly now: Date;
  readonly session: { readonly account: string; readonly cookie: string };
  readonly facts: SiteFacts;
  readonly snapshot: StatusSnapshot;
  /** The last report says nothing about how things stand now. */
  readonly stale: boolean;
  readonly footer: Markup;
}
export interface SettingPorts {
  readonly origin: string;
  readonly secret: string;
  /** Signs what is sent, so that Hail can tell that it came from here. */
  readonly key: string;
  readonly useOnce: UseOnce;
  readonly keep: (change: KeptChange) => Promise<KeepResult>;
  readonly history: (now: Date) => Promise<readonly KeptRow[]>;
  readonly log: (event: string, fields?: Readonly<Record<string, string | number>>) => void;
}
export interface SettingReply {
  readonly status: number;
  readonly body?: string;
  readonly location?: string;
}

/** The repositories that this account may change. Null: nothing here is for it. */
export const mayChange = (facts: SiteFacts | null | undefined, account: string) =>
  facts?.people.find((person) => person.account === account)?.repositories ?? null;

const NOT_NOW = "Settings cannot be changed right now, because Hail";
const SENT = "Sent. Hail looks for changes every few minutes.";
const FULL: Readonly<Record<Exclude<KeepResult, "kept">, string>> = {
  full: "Too many changes wait for Hail already. Try again in an hour.",
  "too-many": "You have asked for many changes in the last hour. Try again later.",
};

/** The form of a request that this site itself sent. Null: it is something else. */
function formOf({ headers, body }: SettingCall, origin: string): URLSearchParams | null {
  const type = headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (headers["origin"] !== origin || type !== "application/x-www-form-urlencoded") return null;
  if (body === undefined || body.byteLength > SETTING_MAX_BYTES) return null;
  try {
    return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
}

/**
 * Invariants:
 * - Hail decides about every change. This side only keeps people away from what
 *   is not theirs, and it signs nothing that they have not seen and confirmed.
 * - What an account may not change looks exactly like what does not exist.
 */
export async function settingRoute(ports: SettingPorts, call: SettingCall): Promise<SettingReply> {
  const { path, query, now, session, facts, snapshot, stale, footer } = call;
  const { account, cookie } = session;
  const { origin, secret, key, log } = ports;
  const message = (status: number, sentence: string, back = "/settings"): SettingReply => ({
    status,
    body: whole(
      html`<h1>Settings</h1>`,
      html`<p>${sentence}</p>`,
      html`<main>
        <p><a href="${back}">Back</a></p>
      </main>`,
      { title: "Settings", footer },
    ),
  });
  const missing = message(404, "Not found.", "/");
  const repositories = mayChange(facts, account);
  if (repositories === null) return missing;
  const isTheirs = (repo: string | null): boolean => repo === null || repositories.includes(repo);

  if (path === "/settings") {
    const repo = query.get("repo");
    if (!isTheirs(repo)) return missing;
    const note = stale
      ? `${NOT_NOW} has not reported for a while.`
      : query.get("sent") === "1"
        ? SENT
        : null;
    return { status: 200, body: settingsPage(facts, { now, footer, repo, repositories, note }) };
  }
  /** Also of others, but nothing about a repository that is not theirs. */
  const past = async () =>
    pastChanges(await ports.history(now)).filter(({ entry }) => isTheirs(entry.repo));
  if (path === "/settings/history")
    return { status: 200, body: historyPage(await past(), call, { now, footer }) };
  if (stale) return message(409, `${NOT_NOW} has not reported for a while.`);
  // Orders count also while the settings of the website do not.
  const isOn = facts.state === "on";
  const notFollowed = message(409, `${NOT_NOW} does not follow the website now.`);
  if (!isOn && ["/settings/change", "/settings/preview"].includes(path)) return notFollowed;
  if (path === "/settings/change") {
    const setting = siteSetting(query.get("path") ?? "");
    const repo = query.get("repo");
    if (setting === undefined || !isTheirs(repo)) return missing;
    return { status: 200, body: settingForm(facts, { setting, repo, footer }) };
  }

  /** What a request wants to move: theirs, in the report, and not over. */
  const movable = (from: URLSearchParams): SnapshotEntry | null => {
    const [repo, kind, number] = [from.get("repo"), from.get("kind"), from.get("number") ?? ""];
    if (repo === null || !isTheirs(repo) || !/^\d{1,10}$/u.test(number)) return null;
    if (kind !== "issue" && kind !== "pull-request") return null;
    const entry = orderedEntry(snapshot, { repo, kind, number: Number(number) });
    return entry === undefined || isOver(entry) ? null : entry;
  };
  if (path === "/settings/place" && call.body === undefined) {
    const entry = movable(query);
    return entry === null ? missing : { status: 200, body: placeForm(entry, footer) };
  }

  const draftOf = (ask: Draft["ask"], before: Draft["before"]): string =>
    writeDraft(secret, cookie, { nonce: randomUUID(), ask, revision: facts.revision, before }, now);
  const whatMoves = (entry: OrderEntry): SettingReply => ({
    status: 200,
    body: movePage(entry, { draftText: draftOf({ order: [entry] }, []), footer }),
  });

  /** The page that asks once more, with what was seen and is asked for in it. */
  const whatChanges = (entry: ChangeEntry): SettingReply => {
    const seen = factOf(facts, entry.path, entry.repo);
    const own = seen?.repo === entry.repo && seen.source === "website";
    const before = [{ value: seen?.value ?? null, until: seen?.until ?? null, own }];
    const ask = { set: [entry] };
    const text = messageOf(
      { ask, revision: facts.revision },
      { site: origin, account, id: randomUUID(), at: now },
    );
    // Hail throws away what is too long. It is better to hear that now.
    if (!isMessageText(text)) return message(400, "This is too long. Shorten it.");
    const draftText = draftOf(ask, before);
    return { status: 200, body: changePage(facts, { draftText, entry, now, footer }) };
  };

  const fields = formOf(call, origin);
  if (fields === null) return message(400, "This form was not accepted. Open the setting again.");
  if (path === "/settings/place") {
    const entry = movable(fields);
    if (entry === null) return missing;
    const { repository: repo, kind, number, order: seen } = entry;
    if (fields.get("seen") !== placeWords(seen))
      return message(409, "Somebody moved it in the meantime. Look at it again first.", "/");
    const to = readPlace(fields);
    if (to === undefined)
      return message(400, "Choose one of the four, with a position from 1 to 1000.", "/");
    return whatMoves({ repo, kind, number, seen, to });
  }
  if (path === "/settings/preview") {
    const read = readForm(fields, facts, now);
    if (!read.ok) {
      const back = new URLSearchParams({ path: fields.get("path") ?? "" });
      const repo = fields.get("repo") ?? "";
      if (repo !== "") back.set("repo", repo);
      return message(400, read.sentence, `/settings/change?${back.toString()}`);
    }
    return isTheirs(read.entry.repo) ? whatChanges(read.entry) : missing;
  }
  if (path === "/settings/undo") {
    const changes = await past();
    const change = changes.find(({ id }) => id === fields.get("id"));
    if (change === undefined) return missing;
    const undo = undoOf(change, changes, call, now);
    if (undo === null)
      return message(
        409,
        "This cannot be undone any more. Look at how it is now.",
        "/settings/history",
      );
    if ("kind" in undo) return whatMoves(undo);
    return isOn ? whatChanges(undo) : notFollowed;
  }

  const read = readDraft(secret, cookie, fields.get("draft") ?? "", now);
  if (read === null)
    return message(400, "This page was open for more than ten minutes. Open the setting again.");
  const { draft, until } = read;
  const isSetting = "set" in draft.ask;
  const asked = "set" in draft.ask ? draft.ask.set : draft.ask.order;
  if (!asked.every(({ repo }) => isTheirs(repo))) return missing;
  if (isSetting && !isOn) return notFollowed;
  // Pressed twice: the first one was sent.
  if (!(await ports.useOnce(`change:${draft.nonce}`, until)).first)
    return { status: 303, location: "/settings?sent=1" };
  if (isSetting && draft.revision !== facts.revision)
    return message(409, "The settings changed in the meantime. Look at them again first.");
  const id = randomUUID();
  const raw = messageOf(draft, { site: origin, account, id, at: now });
  const signature = signMessage(key, raw);
  const before = JSON.stringify(draft.before);
  const kept = await ports.keep({ id, account, at: now, raw, signature, before });
  if (kept !== "kept") return message(429, FULL[kept]);
  const paths = "set" in draft.ask ? draft.ask.set.map((entry) => entry.path).join(",") : "order";
  log("site.change.asked", { paths });
  return { status: 303, location: "/settings?sent=1" };
}
