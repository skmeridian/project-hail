// The verification status page: parsing, checking and rendering of the facts
// under docs/status/. Pure: no file system, no process. scripts/status/facts.ts
// reads the files, scripts/status.ts is the command, and test/docs/status.test.ts holds the data to the tree.

/** The directory of the facts, relative to the repository root: one file for each row. */
export const STATUS_FACTS_PATH = "docs/status";
/** The page rendered from them. It may be older than the facts. */
export const STATUS_PAGE_PATH = "docs/status.md";

/** The five evidence levels, strongest first. The ids are a stable contract of the data file. */
export const LEVEL_IDS = ["live", "integration", "unit", "docs", "not-built"] as const;
export type LevelId = (typeof LEVEL_IDS)[number];

/** Whether a user can reach the item through the `hail` command today. */
export const WIRED_VALUES = ["yes", "no", "n/a"] as const;
export type Wired = (typeof WIRED_VALUES)[number];

export interface StatusLevel {
  readonly id: LevelId;
  readonly name: string;
  readonly meaning: string;
}

export interface StatusRow {
  readonly item: string;
  readonly level: LevelId;
  readonly wired: Wired;
  /** The day the evidence was produced or last confirmed, `YYYY-MM-DD`. */
  readonly date: string;
  /** Repository-relative paths of the tests or documents that back the level. */
  readonly evidence: readonly string[];
  /** Known limits, and what would raise the level. May be empty for a plain unit-tested row. */
  readonly limits: string;
  /** Tree items this row accounts for, such as `forge:gitlab` or `command:config check`. */
  readonly covers: readonly string[];
}

export interface StatusSection {
  readonly id: string;
  readonly title: string;
  readonly intro: string;
  readonly rows: readonly StatusRow[];
}

export interface StatusData {
  readonly levels: readonly StatusLevel[];
  readonly summary: readonly string[];
  readonly sections: readonly StatusSection[];
}

/** The outcome of reading the facts: the data, or what is wrong with its shape. */
export type ParseResult =
  | { readonly ok: true; readonly data: StatusData }
  | { readonly ok: false; readonly problems: readonly string[] };

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * Narrows parsed JSON to `StatusData`. Strict: a missing field, a wrong type
 * or an unknown key is a problem, so a typo never becomes a silently ignored
 * field.
 */
export function parseStatusData(value: unknown): ParseResult {
  const problems: string[] = [];
  const text = (owner: Record<string, unknown>, key: string, at: string, allowEmpty = false) => {
    const found = owner[key];
    if (typeof found !== "string" || (!allowEmpty && found.trim() === "")) {
      problems.push(`${at}.${key} must be a ${allowEmpty ? "" : "non-empty "}string`);
      return "";
    }
    return found;
  };
  const texts = (owner: Record<string, unknown>, key: string, at: string): string[] => {
    const found = owner[key];
    if (!Array.isArray(found) || !found.every((entry) => typeof entry === "string")) {
      problems.push(`${at}.${key} must be a list of strings`);
      return [];
    }
    return found;
  };
  const keys = (owner: Record<string, unknown>, allowed: readonly string[], at: string): void => {
    for (const key of Object.keys(owner)) {
      if (!allowed.includes(key)) problems.push(`${at} has an unknown key "${key}"`);
    }
  };
  const list = (owner: Record<string, unknown>, key: string, at: string): unknown[] => {
    const found = owner[key];
    if (!Array.isArray(found)) {
      problems.push(`${at}.${key} must be a list`);
      return [];
    }
    return found as unknown[];
  };

  if (!isRecord(value)) return { ok: false, problems: ["the data must be an object"] };
  keys(value, ["levels", "summary", "sections"], "data");

  const levels = list(value, "levels", "data").flatMap((entry, index): StatusLevel[] => {
    const at = `levels[${String(index)}]`;
    if (!isRecord(entry)) {
      problems.push(`${at} must be an object`);
      return [];
    }
    keys(entry, ["id", "name", "meaning"], at);
    const id = entry["id"];
    if (!isOneOf(LEVEL_IDS, id)) {
      problems.push(`${at}.id must be one of ${LEVEL_IDS.join(", ")}`);
      return [];
    }
    return [{ id, name: text(entry, "name", at), meaning: text(entry, "meaning", at) }];
  });

  const sections = list(value, "sections", "data").flatMap((entry, index): StatusSection[] => {
    const at = `sections[${String(index)}]`;
    if (!isRecord(entry)) {
      problems.push(`${at} must be an object`);
      return [];
    }
    keys(entry, ["id", "title", "intro", "rows"], at);
    const rows = list(entry, "rows", at).flatMap((raw, rowIndex): StatusRow[] => {
      const rowAt = `${at}.rows[${String(rowIndex)}]`;
      if (!isRecord(raw)) {
        problems.push(`${rowAt} must be an object`);
        return [];
      }
      keys(raw, ["item", "level", "wired", "date", "evidence", "limits", "covers"], rowAt);
      const level = raw["level"];
      const wired = raw["wired"];
      if (!isOneOf(LEVEL_IDS, level)) {
        problems.push(`${rowAt}.level must be one of ${LEVEL_IDS.join(", ")}`);
        return [];
      }
      if (!isOneOf(WIRED_VALUES, wired)) {
        problems.push(`${rowAt}.wired must be one of ${WIRED_VALUES.join(", ")}`);
        return [];
      }
      return [
        {
          item: text(raw, "item", rowAt),
          level,
          wired,
          date: text(raw, "date", rowAt),
          evidence: texts(raw, "evidence", rowAt),
          limits: text(raw, "limits", rowAt, true),
          covers: raw["covers"] === undefined ? [] : texts(raw, "covers", rowAt),
        },
      ];
    });
    return [
      {
        id: text(entry, "id", at),
        title: text(entry, "title", at),
        intro: text(entry, "intro", at),
        rows,
      },
    ];
  });

  const data: StatusData = {
    levels,
    summary: texts(value, "summary", "data"),
    sections,
  };
  return problems.length > 0 ? { ok: false, problems } : { ok: true, data };
}

/** Every row with the section it is in. */
export function allRows(
  data: StatusData,
): { readonly section: StatusSection; readonly row: StatusRow }[] {
  return data.sections.flatMap((section) => section.rows.map((row) => ({ section, row })));
}

/** True for a path the tests of this repository live under, or the CI workflow that runs them. */
function isTestEvidence(path: string): boolean {
  return path.startsWith("test/") || path.startsWith(".github/workflows/");
}

/**
 * The rules a row must keep, whatever the tree looks like.
 *
 * Invariant: a level is a claim, and a claim needs evidence that exists. A
 * row may not say Live-verified or Integration-tested without naming a file,
 * and no row may link to a file that is not there.
 *
 * @param exists Whether a repository-relative path exists.
 * @param today The latest date a row may carry, `YYYY-MM-DD`.
 */
export function checkStatusData(
  data: StatusData,
  exists: (path: string) => boolean,
  today: string,
): string[] {
  const problems: string[] = [];
  if (data.summary.length === 0) problems.push("the summary is empty");
  for (const id of LEVEL_IDS) {
    if (data.levels.filter((level) => level.id === id).length !== 1) {
      problems.push(`level "${id}" must be defined exactly once`);
    }
  }
  const sectionIds = new Set<string>();
  const items = new Set<string>();
  const covered = new Set<string>();
  for (const section of data.sections) {
    if (sectionIds.has(section.id)) problems.push(`section id "${section.id}" is used twice`);
    sectionIds.add(section.id);
    if (section.rows.length === 0) problems.push(`section "${section.id}" has no row`);
  }
  for (const { section, row } of allRows(data)) {
    const at = `${section.id}: "${row.item}"`;
    if (items.has(`${section.id}\n${row.item}`)) problems.push(`${at} appears twice`);
    items.add(`${section.id}\n${row.item}`);
    if (!DATE.test(row.date)) problems.push(`${at} needs an evidence date, YYYY-MM-DD`);
    else if (row.date > today) problems.push(`${at} is dated in the future`);
    if (/[\r\n]/u.test(`${row.item}${row.limits}`)) problems.push(`${at} contains a line break`);
    for (const path of row.evidence) {
      if (path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
        problems.push(`${at} evidence "${path}" must be a repository-relative path`);
      } else if (!exists(path)) {
        problems.push(`${at} links to "${path}", which does not exist`);
      }
    }
    if (row.evidence.length === 0) problems.push(`${at} names no evidence file`);
    if (
      (row.level === "integration" || row.level === "unit") &&
      !row.evidence.some(isTestEvidence)
    ) {
      problems.push(`${at} claims a tested level without naming a test file`);
    }
    if (row.level === "live" && row.limits.trim() === "") {
      problems.push(`${at} is Live-verified and must say which system, when, and read-only or not`);
    }
    if ((row.level === "docs" || row.level === "not-built") && row.limits.trim() === "") {
      problems.push(`${at} must state its limits or what is missing`);
    }
    for (const key of row.covers) {
      if (covered.has(key))
        problems.push(`${at} covers "${key}", which another row already covers`);
      covered.add(key);
    }
  }
  return problems;
}

/** The `covers` keys of the data, with the level of the row that holds each. */
export function coverage(data: StatusData): Map<string, StatusRow> {
  const found = new Map<string, StatusRow>();
  for (const { row } of allRows(data)) for (const key of row.covers) found.set(key, row);
  return found;
}

function cell(text: string): string {
  return text.replace(/\|/gu, "\\|");
}

/** A Markdown table laid out the way the repository's formatter lays one out. */
function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const cells = [header, ...rows].map((line) => line.map(cell));
  const widths = header.map((_, column) =>
    Math.max(3, ...cells.map((line) => (line[column] ?? "").length)),
  );
  const line = (parts: readonly string[]): string =>
    `| ${parts.map((part, column) => part.padEnd(widths[column] ?? 0)).join(" | ")} |`;
  const [head = [], ...body] = cells;
  return [line(head), line(widths.map((width) => "-".repeat(width))), ...body.map(line)];
}

/** The link to a repository-relative path from a page under `docs/`. */
function evidenceLink(path: string): string {
  const target = path.startsWith("docs/") ? path.slice("docs/".length) : `../${path}`;
  return `[${path}](${target})`;
}

const GENERATED = /^Generated on \*\*(\d{4}-\d{2}-\d{2})\*\*/mu;

/** The day a rendered page says it was generated, or null when it does not say. */
export function generatedOn(page: string): string | null {
  return GENERATED.exec(page)?.[1] ?? null;
}

/**
 * Renders the whole page, stamped with the day it is generated. The committed
 * page is refreshed from time to time and not with every change, so it says
 * how old it is and where newer facts are.
 *
 * It prints no totals: two changes that each add a row merge cleanly, but a
 * total merged from both would be wrong.
 */
export function renderStatusPage(data: StatusData, today: string): string {
  const names = new Map(data.levels.map((level) => [level.id, level.name]));
  const factsLink = `${STATUS_FACTS_PATH.slice("docs/".length)}/`;
  const lines: string[] = [
    "# What is confirmed to work, and what is not",
    "",
    `<!-- Generated from ${STATUS_FACTS_PATH}/ by \`pnpm status:write\`. Edit the facts, not this page. -->`,
    "",
    `Generated on **${today}**. This page is refreshed from time to time. What changed since then is already in [the facts it is made from](${factsLink}) and not here.`,
    "",
    `The verification status of Project Hail (HAIL: Human AI Loop). This page says, for each part of Hail, what kind of evidence there is that it works. It is deliberately blunt: where there is doubt, a part is listed at the lower level.`,
    "",
    "## The short version",
    "",
    ...data.summary.map((entry) => `- ${entry}`),
    "",
    "## Evidence levels",
    "",
    "Every row below carries exactly one of these five levels.",
    "",
    ...table(
      ["Level", "What it means"],
      data.levels.map((level) => [`**${level.name}**`, level.meaning]),
    ),
    "",
    "How to read a row:",
    "",
    "- **Level** is the strongest evidence that the code is correct. It says nothing about whether you can use it.",
    "- **Reachable from `hail`** says whether the command line can reach it today. Most tested code is a library that no command calls yet.",
    "- **Evidence date** is the day the evidence was produced or last confirmed.",
    "- **Evidence** links to the tests or documents that back the level.",
    "- **Known limits** says what the evidence does not cover and, where it is not obvious, what would raise the level.",
  ];
  for (const section of data.sections) {
    lines.push(
      "",
      `## ${section.title}`,
      "",
      section.intro,
      "",
      ...table(
        ["Item", "Level", "Reachable from `hail`", "Evidence date", "Evidence", "Known limits"],
        section.rows.map((row) => [
          row.item,
          names.get(row.level) ?? row.level,
          row.wired,
          row.date,
          row.evidence.map(evidenceLink).join(", "),
          row.limits === "" ? "—" : row.limits,
        ]),
      ),
    );
  }
  lines.push(
    "",
    "## Keeping this page true",
    "",
    `The tables are generated from the files under [\`${STATUS_FACTS_PATH}/\`](${factsLink}), one for each row. To change a row, edit its file. An ordinary change does not touch this page; \`pnpm status:write\` refreshes it before a release and from time to time. \`pnpm status:check\` and the test in \`test/docs/status.test.ts\` fail when a fact is malformed, when a row links to a file that does not exist, when a row claims a tested level without naming a test, and when a code-host adapter, bundled runner adapter, command, job kind, secrets provider, observability source file, audit format or deployment directory exists in the tree without a row.`,
    "",
    "A level is raised only with evidence, in the same pull request as the evidence. [CONTRIBUTING.md](../CONTRIBUTING.md#raising-a-verification-level) says what each level requires.",
    "",
  );
  return lines.join("\n");
}
