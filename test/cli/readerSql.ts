import { readFile } from "node:fs/promises";

import { READER_SQL } from "../../scripts/reader-codes.js";

/** The file as shipped, with names of this test run: roles and schemas are shared by the whole server. */
export async function readerSql(role: string, publisher: string, schema: string): Promise<string> {
  const file = await readFile(READER_SQL, "utf8");
  return file
    .replaceAll("hail_reader", role)
    .replaceAll("hail_publisher", publisher)
    .replaceAll("hail_site", `${schema}_site`)
    .replaceAll("hail_read.", `${schema}.`)
    .replaceAll(/\bhail_read\b/gu, schema);
}
