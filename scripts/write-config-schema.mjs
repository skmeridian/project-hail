// Writes schema/hail.config.schema.json from the zod schema in src/config.
// Run after any schema change:  node --import tsx scripts/write-config-schema.mjs
// A unit test fails when the committed file and the code disagree.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { toJsonSchema } from "../src/config/jsonSchema.ts";

const target = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "schema",
  "hail.config.schema.json",
);
const text = await format(JSON.stringify(toJsonSchema()), { parser: "json", printWidth: 100 });
await writeFile(target, text, "utf8");
console.log(`wrote ${path.relative(process.cwd(), target)}`);
