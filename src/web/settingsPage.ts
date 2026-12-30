/** All settings that can be changed on the website, for all repositories or one. Pure. No script. */
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { SITE_SETTINGS } from "../util/siteSettingList.js";
import type { SiteSetting } from "../util/siteSettingList.js";
import { row, whole } from "./pageParts.js";
import { factOf } from "./settingForm.js";
import { SETTING_GROUPS, SETTING_WORDS, sourceWords, valueWords } from "./settingWords.js";
import type { SiteFacts } from "./wire.js";

const placeLink = (repo: string | null, present: boolean): Markup => {
  const words = repo ?? "For all repositories";
  const query = repo === null ? "" : `?${new URLSearchParams({ repo }).toString()}`;
  return present
    ? html`<li><strong>${words}</strong></li>`
    : html`<li><a href="/settings${query}">${words}</a></li>`;
};

/** `repositories`: the ones that this person may change. No other name is shown. */
export function settingsPage(
  facts: SiteFacts,
  options: {
    readonly now: Date;
    readonly footer?: Markup;
    readonly repo: string | null;
    readonly repositories: readonly string[];
    readonly note?: string | null;
  },
): string {
  const { now, footer, repo, repositories, note = null } = options;
  const title = "Settings";
  const line = ({ path, ...setting }: SiteSetting): Markup | null => {
    const fact = factOf(facts, path, repo);
    if (fact === undefined) return null;
    const query = new URLSearchParams({ path, ...(repo === null ? {} : { repo }) });
    const change =
      facts.state === "on"
        ? html` <a href="${`/settings/change?${query.toString()}`}">Change</a>`
        : null;
    return row(
      SETTING_WORDS[path]?.name ?? "",
      html`${valueWords({ path, ...setting }, fact.value)}.
        <small
          >${sourceWords(fact, now)}${
            repo !== null && fact.repo === null ? " The same as for all repositories." : null
          }${fact.covers ? " The settings file says something else." : null}${
            fact.beaten
              ? " A change for all repositories does not count here, because the file has a value for this one."
              : null
          }</small
        >${change}`,
    );
  };
  const groups = SETTING_GROUPS.map((group) => {
    const rows = SITE_SETTINGS.filter(({ path }) => SETTING_WORDS[path]?.group === group).map(line);
    return rows.every((one) => one === null)
      ? null
      : html`<section>
          <h2>${group}</h2>
          <dl>${rows}</dl>
        </section>`;
  });
  const state = {
    on:
      repo === null
        ? html`<p>Changing these needs admin rights in every repository that Hail serves.</p>`
        : null,
    refused: html`<p class="warning">
      The changes made here do not fit the settings file any more, so Hail goes by the file alone
      and starts no AI. A person has to correct this on the computer of Hail.
    </p>`,
    "too-large": html`<p class="warning">There are too many settings to show them here.</p>`,
  }[facts.state];
  return whole(
    html`<h1>${title}</h1>`,
    html`<nav>
      <ul>
        ${[null, ...repositories].map((one) => placeLink(one, one === repo))}
      </ul>
    </nav>`,
    html`<main>
      ${note === null ? null : html`<p>${note}</p>`} ${state} ${groups}
      <p><a href="/settings/history">Earlier changes</a></p>
      <p><a href="/">All issues and pull requests</a></p>
    </main>`,
    { title, footer },
  );
}
