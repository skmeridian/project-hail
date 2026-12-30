/** "Earlier changes": what people asked for, what became of it, and undo. Pure. No script. */
import type { StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { isSiteRefusal } from "../util/siteRefusal.js";
import type { SiteRefusal } from "../util/siteRefusal.js";
import { siteSetting } from "../util/siteSettingList.js";
import { undoOf } from "./changeHistory.js";
import type { PastChange } from "./changeHistory.js";
import { moment, whole } from "./pageParts.js";
import { orderTitle, placeWords } from "./placePage.js";
import { SETTING_WORDS, valueWords } from "./settingWords.js";
import type { SiteFacts } from "./wire.js";

const HOUR_MS = 60 * 60_000;

const REFUSALS: Readonly<Record<SiteRefusal, string>> = {
  file: "the settings file has a mistake",
  off: "the settings file does not let the website change anything",
  path: "this setting cannot be changed on the website",
  repository: "Hail does not serve this repository",
  twice: "it named the same thing twice",
  value: "this setting cannot have this value",
  limit: "it is more than the settings file allows",
  loosens: "the settings file does not let the website ask people less",
  model: "the settings file does not offer this AI with this model",
  conflict: "it does not fit the other settings",
  signature: "the signature did not match, so the key of the website and of Hail differ",
  shape: "it could not be read",
  site: "it was meant for another website",
  "too-old": "it was more than an hour old",
  "from-the-future": "the clocks of the website and of Hail differ",
  "not-allowed": "this account may not change anything",
  unreadable: "the settings could not be read",
  "changed-meanwhile": "somebody else had changed the settings in the meantime",
  "no-rights": "the account does not have enough rights at the code host",
  nothing: "it was like that already",
  "not-found": "Hail does not know this issue or pull request",
  finished: "the issue or pull request was finished already",
};

function became({ state, reason, at, settledAt }: PastChange, now: Date): Markup | string {
  const age = now.getTime() - at.getTime();
  switch (state) {
    case "waiting":
      return age >= HOUR_MS
        ? "Hail did not fetch it within an hour, so it does not count."
        : "It waits for Hail.";
    case "received":
      return age >= 24 * HOUR_MS
        ? "Hail fetched it, but has not said what became of it."
        : "Hail has it and is checking it.";
    case "applied":
      return settledAt === null
        ? "Hail took it over."
        : html`Hail took it over ${moment(settledAt, now)}.`;
    case "refused":
      return isSiteRefusal(reason)
        ? `Hail turned it down: ${REFUSALS[reason]}.`
        : "Hail turned it down.";
  }
}

/** `changes`: only those that this person may see. */
export function historyPage(
  changes: readonly PastChange[],
  { facts, snapshot }: { readonly facts: SiteFacts; readonly snapshot: StatusSnapshot },
  { now, footer }: { readonly now: Date; readonly footer?: Markup },
): string {
  const title = "Earlier changes";
  const each = changes.map((change) => {
    const { id, account, at, entry, before } = change;
    const undo =
      undoOf(change, changes, { facts, snapshot }, now) === null
        ? null
        : html`<form method="post" action="/settings/undo">
            <input type="hidden" name="id" value="${id}" />
            <button type="submit">Undo</button>
          </form>`;
    const who = html`<small
      >By account ${account}, ${moment(at, now)}. ${became(change, now)}</small
    >`;
    if ("kind" in entry) {
      return html`<li>
        <p>
          <strong>${orderTitle(entry)}</strong><br />
          From ${placeWords(entry.seen)} to ${placeWords(entry.to)}.<br />
          ${who}
        </p>
        ${undo}
      </li>`;
    }
    const { path, repo, value, until, remove } = entry;
    const setting = siteSetting(path);
    const { group, name } = SETTING_WORDS[path] ?? { group: "", name: "" };
    if (setting === undefined) return null;
    const then = remove === true ? "what the settings file says" : valueWords(setting, value);
    return html`<li>
      <p>
        <strong>${`${group}: ${name}`}</strong>, ${repo ?? "for all repositories"}<br />
        ${before === null ? null : html`From “${valueWords(setting, before.value)}” `}to
        “${then}”${until === null ? null : html`, ends ${moment(new Date(until), now)}`}.<br />
        ${who}
      </p>
      ${undo}
    </li>`;
  });
  return whole(
    html`<h1>${title}</h1>`,
    html`<p>What was asked for on this website in the last 30 days, newest first.</p>`,
    html`<main>
      ${
        changes.length === 0
          ? html`<p>Nothing yet.</p>`
          : html`<ul>
              ${each}
            </ul>`
      }
      <p><a href="/settings">Settings</a></p>
    </main>`,
    { title, footer },
  );
}
