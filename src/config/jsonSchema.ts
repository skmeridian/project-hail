import { z } from "zod";
import { root } from "./schema/root.js";

/** Where the published JSON Schema lives; editors use it to check and complete `hail.config.yaml`. */
export const JSON_SCHEMA_ID =
  "https://raw.githubusercontent.com/skmeridian/project-hail/main/schema/hail.config.schema.json";

/** A JSON Schema document as plain data. */
export type JsonSchema = Readonly<Record<string, unknown>>;

/**
 * The configuration schema as JSON Schema (draft 2020-12), derived from the
 * zod schema so the two cannot disagree about keys, types or defaults.
 *
 * It describes the file as written (the input side: a key with a default is
 * optional). Rules that span several settings, and a few format checks that
 * JSON Schema cannot express, are enforced only by the loader; a file that
 * passes this schema can still be rejected by `hail`, never the reverse.
 */
export function toJsonSchema(): JsonSchema {
  const schema = z.toJSONSchema(root, {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
    reused: "ref",
  });
  const { $schema, ...rest } = schema;
  return {
    $schema,
    $id: JSON_SCHEMA_ID,
    title: "Project Hail configuration",
    description: "The hail.config.yaml file. See docs/configuration.md.",
    ...rest,
  };
}
