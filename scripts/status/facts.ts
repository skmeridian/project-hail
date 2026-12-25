// Reads the facts of the verification status page: one small file for each row,
// so that two changes to different rows never touch the same file.
//
//   docs/status/page.json                      the levels and the short version
//   docs/status/<nn>-<section id>/section.json title and introduction
//   docs/status/<nn>-<section id>/<nnn>-<slug>.json   one row
//
// The numbers give the order and need not be unique.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { STATUS_FACTS_PATH, parseStatusData } from "./render.js";
import type { ParseResult } from "./render.js";

/** One file of facts: its path under `docs/status/`, with `/` on every platform, and its text. */
export interface FactFile {
  readonly path: string;
  readonly text: string;
}

const SECTION = /^(\d{2}-([a-z0-9-]+))\/section\.json$/u;
const ROW = /^(\d{2}-[a-z0-9-]+)\/\d{3}-[a-z0-9-]+\.json$/u;
const PAGE = "page.json";

const byPath = (a: { readonly path: string }, b: { readonly path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * Puts the files together, in the order of their names. Pure.
 *
 * Invariant: no file is left out silently. One with an unexpected name, one
 * that is not JSON and a section without a description are problems, and
 * every problem names its file.
 */
export function assembleFacts(files: readonly FactFile[]): ParseResult {
  const problems: string[] = [];
  const parsed = [...files].sort(byPath).flatMap(({ path, text }) => {
    try {
      return [{ path, value: JSON.parse(text) as unknown }];
    } catch {
      problems.push(`${path}: is not valid JSON`);
      return [];
    }
  });
  const isKnown = (path: string): boolean => path === PAGE || SECTION.test(path) || ROW.test(path);
  for (const { path } of files) {
    if (!isKnown(path)) problems.push(`${path}: has a name that is not one of the expected ones`);
  }
  const page = parsed.find(({ path }) => path === PAGE)?.value;
  if (page === undefined) problems.push(`${PAGE}: is missing or cannot be read`);
  const sections = parsed.flatMap(({ path, value }) => {
    const [, dir, id] = SECTION.exec(path) ?? [];
    if (dir === undefined) return [];
    return [{ path, id, value, rows: parsed.filter((file) => ROW.exec(file.path)?.[1] === dir) }];
  });
  const described = new Set(sections.map(({ path }) => path.split("/")[0]));
  for (const { path } of parsed) {
    if (ROW.test(path) && !described.has(path.split("/")[0])) {
      problems.push(`${path}: its directory has no section.json`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const result = parseStatusData({
    ...(page as object),
    sections: sections.map(({ id, value, rows }) => ({
      ...(value as object),
      id,
      rows: rows.map((row) => row.value),
    })),
  });
  if (result.ok) return result;
  // The parser counts sections and rows; a person needs the file.
  const named = (problem: string): string =>
    problem.replace(
      /^sections\[(\d+)\](?:\.rows\[(\d+)\])?/u,
      (whole, section: string, row: string | undefined) => {
        const found = sections[Number(section)];
        const file = row === undefined ? found : found?.rows[Number(row)];
        return file === undefined ? whole : `${file.path}: `;
      },
    );
  return { ok: false, problems: result.problems.map(named) };
}

/** Reads every file under `docs/status/` of the repository at `root`. */
export function readFacts(root: string): ParseResult {
  const base = join(root, ...STATUS_FACTS_PATH.split("/"));
  const under = (dir: string): string[] =>
    readdirSync(join(base, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      return entry.isDirectory() ? under(path) : [path];
    });
  return assembleFacts(
    under("").map((path) => ({ path, text: readFileSync(join(base, ...path.split("/")), "utf8") })),
  );
}
