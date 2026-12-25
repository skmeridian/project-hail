/**
 * Writes the closed lists of reason codes and of tool names into
 * `deploy/postgres/reader.sql`. Run it with `pnpm reader:write` after a change
 * of the sentences in `src/core/statusReasons.ts` or of the names in
 * `src/runners/process/toolNames.ts`; a test fails until both hold the same.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

import { STATUS_CODES } from "../src/core/statusReasons.js";
import { KNOWN_TOOLS } from "../src/runners/process/toolNames.js";

export const READER_SQL = fileURLToPath(new URL("../deploy/postgres/reader.sql", import.meta.url));

/** The file with both lists in their places. Pure. */
export const withLists = (sql: string): string =>
  withTools(withCodes(sql, STATUS_CODES), [...KNOWN_TOOLS]);

/** The codes in their place: one line for each first letter, so that two changes seldom meet. Pure. */
function withCodes(sql: string, codes: readonly string[]): string {
  const lines = [...new Set(codes.map((code) => code.charAt(0)))]
    .sort()
    .map((letter) => codes.filter((code) => code.startsWith(letter)).join(","));
  return sql.replace(
    /(\$\$ SELECT value = ANY \('\{\r?\n)[^}]*(\r?\n {2}\}'::text\[\]\))/u,
    (_all, before: string, end: string) => `${before}${lines.join(",\n")}${end}`,
  );
}

/** The names of the tools in their place, on one line. Pure. */
function withTools(sql: string, names: readonly string[]): string {
  return sql.replace(
    /(value = ANY \('\{\r?\n)[^}]*?( {2}\}'::text\[\]\) THEN value ELSE 'other')/u,
    (_all, before: string, end: string) => `${before}${[...names].sort().join(",")}\n${end}`,
  );
}

if (argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(READER_SQL, withLists(readFileSync(READER_SQL, "utf8")));
}
