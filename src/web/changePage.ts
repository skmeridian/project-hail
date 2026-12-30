/** "What changes": the last page before a change is sent. Pure. No script. */
import { tryParseDuration } from "../util/duration.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { siteSetting } from "../util/siteSettingList.js";
import type { ChangeEntry } from "./changeMessage.js";
import { moment, whole } from "./pageParts.js";
import { factOf } from "./settingForm.js";
import { SETTING_WORDS, valueWords } from "./settingWords.js";
import type { SiteFacts } from "./wire.js";

/** Whether less is asked of a person than now. */
function isLooser(path: string, before: unknown, after: unknown): boolean {
  if (path === "build.enabled") return before === false && after === true;
  if (path === "build.plan_approval.labels")
    return Array.isArray(before) && Array.isArray(after) && before.some((l) => !after.includes(l));
  // The options stand from what lets most through to what asks a person most.
  const options: readonly unknown[] = siteSetting(path)?.options ?? [];
  return options.includes(after) && options.indexOf(after) < options.indexOf(before);
}

const amount = (value: unknown): number =>
  typeof value === "string" ? (tryParseDuration(value) ?? Number.NaN) : Number(value);

/** Whether everything stays as it is, also for how long and for whom. */
function isSame(facts: SiteFacts, { repo, path, value, until, remove }: ChangeEntry): boolean {
  const now = factOf(facts, path, repo);
  if (remove === true || now === undefined || now.repo !== repo) return false;
  return (
    until === null && now.until === null && JSON.stringify(now.value) === JSON.stringify(value)
  );
}

/** What Hail would turn down, as far as this page can tell. Hail itself decides. */
function warningOf(facts: SiteFacts, { repo, path, value, remove }: ChangeEntry): string | null {
  if (remove === true) return null;
  const before = factOf(facts, path, repo)?.value;
  const guard = siteSetting(path)?.guard;
  if (guard === "gate" && isLooser(path, before, value) && !facts.loosen.includes(path))
    return "The settings file does not allow this here, so Hail will turn it down.";
  if (guard === "cost" && facts.max[path] === undefined && amount(value) > amount(before))
    return "The settings file sets no maximum for this, so it can only be lowered here. Hail will turn this down.";
  return null;
}

export function changePage(
  facts: SiteFacts,
  options: {
    readonly draftText: string;
    readonly entry: ChangeEntry;
    readonly now: Date;
    readonly footer?: Markup;
  },
): string {
  const { draftText, entry, now, footer } = options;
  const { repo, path, value, until } = entry;
  const setting = siteSetting(path);
  const { group, name } = SETTING_WORDS[path] ?? { group: "", name: "" };
  const words = (of: unknown): string => (setting === undefined ? "" : valueWords(setting, of));
  const then = entry.remove === true ? "what the settings file says" : words(value);
  const query = new URLSearchParams({ path, ...(repo === null ? {} : { repo }) });
  const warning = warningOf(facts, entry);
  return whole(
    html`<h1>What changes</h1>`,
    html`<p>
      ${`${group}: ${name}`}, ${repo === null ? "for all repositories" : html`for ${repo}`}
    </p>`,
    html`<main>
      <p>Now: ${words(factOf(facts, path, repo)?.value ?? null)}</p>
      <p>Then: ${then}${until === null ? null : html`. It ends ${moment(new Date(until), now)}`}</p>
      ${warning === null ? null : html`<p class="warning">${warning}</p>`}
      ${
        isSame(facts, entry)
          ? html`<p>Nothing would change.</p>`
          : html`<p>
                Hail checks this itself and starts again with the new setting. Work that runs now is
                finished with the old one.
              </p>
              <form method="post" action="/settings/confirm">
                <input type="hidden" name="draft" value="${draftText}" />
                <button type="submit">Change it</button>
              </form>`
      }
      <p><a href="${`/settings/change?${query.toString()}`}">Back</a></p>
    </main>`,
    { title: "What changes", footer },
  );
}
