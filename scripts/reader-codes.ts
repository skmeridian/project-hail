/**
 * Writes the closed list of reason codes into `deploy/postgres/reader.sql`.
 * Run it with `pnpm reader:write` after a change of the sentences in
 * `src/core/statusReasons.ts`; a test fails until both hold the same.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

import { STATUS_CODES } from "../src/core/statusReasons.js";

export const READER_SQL = fileURLToPath(new URL("../deploy/postgres/reader.sql", import.meta.url));

/** The file with the list in its place: one line for each first letter, so that two changes seldom meet. Pure. */
export function withCodes(sql: string, codes: readonly string[]): string {
  const lines = [...new Set(codes.map((code) => code.charAt(0)))]
    .sort()
    .map((letter) => codes.filter((code) => code.startsWith(letter)).join(","));
  return sql.replace(
    /(\$\$ SELECT value = ANY \('\{\r?\n)[^}]*(\r?\n {2}\}'::text\[\]\))/u,
    (_all, before: string, end: string) => `${before}${lines.join(",\n")}${end}`,
  );
}

if (argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(READER_SQL, withCodes(readFileSync(READER_SQL, "utf8"), STATUS_CODES));
}
