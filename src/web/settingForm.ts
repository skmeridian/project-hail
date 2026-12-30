/** The form for one setting, and what a person sent with it. Pure. No script. */
import { tryParseDuration } from "../util/duration.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { EFFORTS, siteSetting } from "../util/siteSettingList.js";
import type { SiteSetting } from "../util/siteSettingList.js";
import { isValidRepoSlug } from "../util/threadKey.js";
import type { ChangeEntry } from "./changeMessage.js";
import { whole } from "./pageParts.js";
import { SETTING_WORDS, optionWords, valueWords } from "./settingWords.js";
import type { SiteFacts } from "./wire.js";

type Fact = SiteFacts["settings"][number];
type Option = readonly [value: string, words: string];

const DAY_MS = 86_400_000;
const UNTIL: readonly (readonly [...Option, days: number | null])[] = [
  ["", "Until somebody changes it", null],
  ["1d", "For 1 day", 1],
  ["3d", "For 3 days", 3],
  ["7d", "For 1 week", 7],
  ["14d", "For 2 weeks", 14],
];
const AGENT_ROWS = 5;
const BACKUP_ROWS = 3;
const MOST_LABELS = 20;
const NUMBERED = ["First", "Second", "Third", "Fourth", "Fifth"];
const OWN_CHOICE = "the AI's own choice";

/** What counts for this repository now. What it shares with all is reported for all only. */
export const factOf = (facts: SiteFacts, path: string, repo: string | null): Fact | undefined =>
  facts.settings.find((fact) => fact.path === path && fact.repo === repo) ??
  facts.settings.find((fact) => fact.path === path && fact.repo === null);

/** Whether this very place holds a value of the website, which can be taken away. */
const isOwn = (facts: SiteFacts, path: string, repo: string | null): boolean =>
  facts.settings.some(
    (fact) => fact.path === path && fact.repo === repo && fact.source === "website",
  );

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const texts = (value: unknown): string[] =>
  listOf(value).filter((item): item is string => typeof item === "string");
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

interface Backup {
  readonly agent: string;
  readonly model?: string;
  readonly effort?: string;
}
const backupOf = (value: unknown): Backup | null => {
  if (typeof value === "string") return { agent: value };
  if (typeof value !== "object" || value === null || !("agent" in value)) return null;
  const { agent, model, effort } = value as Readonly<Record<string, unknown>>;
  if (typeof agent !== "string") return null;
  return {
    agent,
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof effort === "string" ? { effort } : {}),
  };
};
/** An agent with a model as one choice, because no script can fit the models to the agent. Names hold no space. */
const seatOf = ({ agent, model }: Backup): string =>
  model === undefined ? agent : `${agent} ${model}`;

/** The choices of a list, with the present value whatever it is, so that the form never shows another one. */
function including(options: readonly Option[], ...present: readonly string[]): readonly Option[] {
  const missing = present.filter(
    (value) => value !== "" && !options.some(([known]) => known === value),
  );
  return [...options, ...missing.map((value): Option => [value, value])];
}

/** One field: its name, what a person reads, and what may come back. `any`: a text of one line; `lines`: of several. */
interface Field {
  readonly name: string;
  readonly label: string;
  readonly present: string;
  readonly takes: readonly Option[] | "any" | "lines" | "number";
}

/** The fields of a setting with what is in force now. The page and the reader go by this one list. */
function fieldsOf(facts: SiteFacts, setting: SiteSetting, repo: string | null): readonly Field[] {
  const present = factOf(facts, setting.path, repo)?.value ?? null;
  const agents = facts.agents.map(({ name }): Option => [name, name]);
  const one = (label: string, takes: Field["takes"], now = textOf(present)): Field[] => [
    { name: "value", label, present: now, takes },
  ];
  /** What nobody chose shows as such. It cannot be sent. */
  const choices = (options: readonly Option[]): readonly Option[] =>
    present === null ? [["", valueWords(setting, null)], ...options] : options;
  const efforts = EFFORTS.map((level): Option => [level, level]);
  switch (setting.kind) {
    case "agents": {
      const now = texts(present);
      return Array.from({ length: Math.max(AGENT_ROWS, now.length) }, (_, row) => ({
        ...{ name: `agent-${String(row)}`, present: now[row] ?? "" },
        label: row === 0 ? "AI" : "Then",
        takes: [...(row === 0 ? [] : [["", "nobody"] as const]), ...including(agents, ...now)],
      }));
    }
    case "model": {
      const [, role = ""] = setting.path.split(".");
      const seats = texts(factOf(facts, `roles.${role}.agents`, repo)?.value);
      const models = facts.agents
        .filter(({ name }) => seats.includes(name))
        .flatMap(({ models: own }) => own);
      const options = [...new Set(models)].map((model): Option => [model, model]);
      return one("Model", choices(including(options, textOf(present))));
    }
    case "effort":
      return one("Effort", choices(efforts));
    case "backups": {
      const now = listOf(present).flatMap((item) => backupOf(item) ?? []);
      const seats = facts.agents.flatMap(({ name, models }): Option[] => [
        [name, name],
        ...models.map((model): Option => [`${name} ${model}`, `${name} with ${model}`]),
      ]);
      const all = including(seats, ...now.map(seatOf));
      return Array.from({ length: Math.max(BACKUP_ROWS, now.length) }, (_, row): Field[] => {
        const here = now[row];
        const nth = `${NUMBERED[row] ?? "Next"} backup`;
        return [
          {
            ...{ name: `seat-${String(row)}`, label: nth },
            present: here === undefined ? "" : seatOf(here),
            takes: [["", "nobody"], ...all],
          },
          {
            ...{ name: `effort-${String(row)}`, label: "Its effort" },
            present: here?.effort ?? "",
            takes: [["", "the same as the first AI"], ...efforts],
          },
        ];
      }).flat();
    }
    case "count":
      return one("Number", "number", typeof present === "number" ? String(present) : "");
    case "duration":
      return one("Time, for example 90m, 12h or 2d", "any");
    case "choice":
      return one(
        "Choice",
        (setting.options ?? []).map((option): Option => [option, optionWords(option)]),
      );
    case "switch":
      return one(
        "Choice",
        [
          ["on", "on"],
          ["off", "off"],
        ],
        present === true ? "on" : "off",
      );
    case "label":
      return one("Label", "any");
    case "labels":
      return one("Labels, one in each line", "lines", texts(present).join("\n"));
  }
}

function control({ name, label, present, takes }: Field): Markup {
  if (takes === "lines")
    return html`<label>${label} <textarea name="${name}">${`\n${present}`}</textarea></label>`;
  if (takes === "any")
    return html`<label
      >${label} <input name="${name}" value="${present}" maxlength="200"
    /></label>`;
  if (takes === "number")
    return html`<label
      >${label} <input type="number" min="0" name="${name}" value="${present}"
    /></label>`;
  return html`<label>${label} ${selectOf(name, takes, present)}</label>`;
}

const selectOf = (name: string, options: readonly Option[], present: string): Markup =>
  html`<select name="${name}">
    ${options.map(([value, words]) =>
      value === present
        ? html`<option value="${value}" selected>${words}</option>`
        : html`<option value="${value}">${words}</option>`,
    )}
  </select>`;

export function settingForm(
  facts: SiteFacts,
  options: {
    readonly setting: SiteSetting;
    readonly repo: string | null;
    readonly footer?: Markup;
  },
): string {
  const { setting, repo, footer } = options;
  const { group, name } = SETTING_WORDS[setting.path] ?? { group: "", name: "" };
  const title = `${group}: ${name}`;
  const value = factOf(facts, setting.path, repo)?.value ?? null;
  const max = facts.max[setting.path];
  const place = html`<input type="hidden" name="path" value="${setting.path}" />
    <input type="hidden" name="repo" value="${repo ?? ""}" />`;
  const back =
    repo === null ? "/settings" : `/settings?${new URLSearchParams({ repo }).toString()}`;
  return whole(
    html`<h1>${title}</h1>`,
    html`<p>${repo === null ? "For all repositories" : html`For ${repo}`}</p>`,
    html`<main>
      <p>Now: ${valueWords(setting, value)}</p>
      <form method="post" action="/settings/preview">
        ${place} ${fieldsOf(facts, setting, repo).map(control)}
        ${max === undefined ? null : html`<p>The settings file allows at most ${max} here.</p>`}
        <label
          >How long
          ${selectOf(
            "until",
            UNTIL.map(([days, words]): Option => [days, words]),
            "",
          )}</label
        >
        <button type="submit">Show what changes</button>
      </form>
      ${
        isOwn(facts, setting.path, repo)
          ? html`<form method="post" action="/settings/preview">
              ${place}
              <button type="submit" name="remove" value="1">Back to the settings file</button>
            </form>`
          : null
      }
      <p><a href="${back}">All settings</a></p>
    </main>`,
    { title, footer },
  );
}

export type FormResult =
  | { readonly ok: true; readonly entry: ChangeEntry }
  | { readonly ok: false; readonly sentence: string };

const BROKEN = "This form is not complete. Open the setting again.";
const failed = (sentence: string): FormResult => ({ ok: false, sentence });
/** One line without signs that nobody can see. */
const isLine = (text: string): boolean => text.length <= 200 && !/\p{Cc}/u.test(text);

/** Why the form was not taken. */
class FormError extends Error {}

/**
 * What a person asks for. Nothing of the form is taken as given: only the
 * fields that this setting has now, each exactly once, and from a list only
 * what stands on it. Hail judges the change itself.
 */
export function readForm(fields: URLSearchParams, facts: SiteFacts, now: Date): FormResult {
  const names = [...fields.keys()].sort();
  const setting = siteSetting(fields.get("path") ?? "");
  const repo = fields.get("repo") === "" ? null : fields.get("repo");
  if (setting === undefined || !names.includes("repo")) return failed(BROKEN);
  if (repo !== null && !isValidRepoSlug(repo)) return failed(BROKEN);
  const { path } = setting;
  if (names.join() === "path,remove,repo" && fields.get("remove") === "1")
    return isOwn(facts, path, repo)
      ? { ok: true, entry: { repo, path, remove: true, until: null } }
      : failed("Nobody has changed this on the website, or it was taken back already.");

  const known = fieldsOf(facts, setting, repo);
  const expected = ["path", "repo", "until", ...known.map(({ name }) => name)].sort();
  const until = UNTIL.find(([word]) => word === fields.get("until"));
  if (names.join("\n") !== expected.join("\n") || until === undefined) return failed(BROKEN);
  const [, , days] = until;
  try {
    const sent = new Map(known.map((field) => [field.name, taken(field, fields)]));
    const value = valueOf(setting, facts, sent);
    const end = days === null ? null : new Date(now.getTime() + days * DAY_MS).toISOString();
    return { ok: true, entry: { repo, path, value, until: end } };
  } catch (error) {
    if (error instanceof FormError) return failed(error.message);
    throw error;
  }
}

/** The text of one field, when it is one that the field can have. */
function taken({ name, takes }: Field, fields: URLSearchParams): string {
  const text = fields.get(name) ?? "";
  if (typeof takes === "object") {
    if (!takes.some(([value]) => value === text))
      throw new FormError("One of these choices does not exist any more. Open the setting again.");
    return text;
  }
  if (takes !== "lines" && !isLine(text)) throw new FormError("This text is too long.");
  return text.trim();
}

function valueOf(
  setting: SiteSetting,
  facts: SiteFacts,
  sent: ReadonlyMap<string, string>,
): unknown {
  const value = sent.get("value") ?? "";
  const rows = (name: string): string[] =>
    [...sent].filter(([key]) => key.startsWith(`${name}-`)).map(([, text]) => text);
  switch (setting.kind) {
    case "agents": {
      const agents = rows("agent").filter((name) => name !== "");
      if (new Set(agents).size !== agents.length) throw new FormError("Choose each AI only once.");
      return agents;
    }
    case "backups": {
      const efforts = rows("effort");
      const backups = rows("seat").flatMap((seat, row): (string | Backup)[] => {
        const effort = efforts[row] ?? "";
        if (seat === "") {
          if (effort !== "")
            throw new FormError("Choose the AI of each backup that has an effort.");
          return [];
        }
        const [agent = "", model] = seat.split(" ");
        if (model === undefined && effort === "") return [agent];
        return [
          {
            agent,
            ...(model === undefined ? {} : { model }),
            ...(effort === "" ? {} : { effort }),
          },
        ];
      });
      const each = backups.map((backup) => JSON.stringify(backup));
      if (new Set(each).size !== each.length) throw new FormError("Choose each backup only once.");
      return backups;
    }
    case "count": {
      const count = Number(value);
      if (!/^\d{1,15}$/u.test(value)) throw new FormError("Write a whole number.");
      const max = facts.max[setting.path];
      if (typeof max === "number" && count > max)
        throw new FormError(`The settings file allows at most ${String(max)} here.`);
      return count;
    }
    case "duration":
      if (tryParseDuration(value) === null)
        throw new FormError("Write a number and one of m, h or d, for example 12h.");
      return value;
    case "labels": {
      const labels = value
        .split(/\r\n|\r|\n/u)
        .map((line) => line.trim())
        .filter((line) => line !== "");
      if (labels.length > MOST_LABELS)
        throw new FormError(`At most ${String(MOST_LABELS)} labels are possible.`);
      if (!labels.every(isLine)) throw new FormError("One of the labels is too long.");
      return labels;
    }
    case "switch":
      return value === "on";
    case "label":
      if (value === "") throw new FormError("Write a label.");
      return value;
    case "model":
    case "effort":
    case "choice":
      if (value === "") throw new FormError(`Choose something other than ${OWN_CHOICE}.`);
      return value;
  }
}
