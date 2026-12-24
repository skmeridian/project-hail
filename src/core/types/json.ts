/** A JSON scalar. */
export type JsonPrimitive = string | number | boolean | null;

/**
 * A value that survives a round trip through a `jsonb` column unchanged.
 * Everything persisted as JSON (job payloads, outcomes, runtime configuration
 * values) is typed with this so a `Date`, `undefined` or class instance cannot
 * be stored by accident and come back as something else.
 */
export type JsonValue =
  JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** A JSON object; the shape of every job payload. */
export type JsonObject = { readonly [key: string]: JsonValue };
