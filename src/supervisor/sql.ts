/**
 * The slice of a Postgres client the supervisor's stores need. A `pg.Pool`
 * and a `pg.Client` both satisfy it, and so does any wrapper that adds
 * retries or metrics, so these stores do not depend on how the rest of the
 * system connects.
 */
export interface SqlExecutor {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly unknown[]; readonly rowCount: number | null }>;
}

const ID = /^[0-9]{1,18}$/u;

/**
 * True for a string that is a valid generated identifier. Stores check ids
 * before they reach SQL so a malformed id reads as "not found" rather than
 * raising a cast error.
 */
export function isRowId(id: string): boolean {
  return ID.test(id);
}

/** Reads a column from a row of unknown shape. */
export function column(row: unknown, name: string): unknown {
  return typeof row === "object" && row !== null
    ? (row as Record<string, unknown>)[name]
    : undefined;
}

/** A text column that must be present. */
export function text(row: unknown, name: string): string {
  const value = column(row, name);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  throw new Error(`column ${name} is not text`);
}

/** A nullable text column. */
export function textOrNull(row: unknown, name: string): string | null {
  return column(row, name) == null ? null : text(row, name);
}

/** A nullable integer column. */
export function intOrNull(row: unknown, name: string): number | null {
  const value = column(row, name);
  if (value == null) return null;
  if (typeof value === "number") return value;
  throw new Error(`column ${name} is not an integer`);
}

/** A timestamp column that must be present. */
export function date(row: unknown, name: string): Date {
  const value = column(row, name);
  if (value instanceof Date) return value;
  throw new Error(`column ${name} is not a timestamp`);
}

/** A nullable timestamp column. */
export function dateOrNull(row: unknown, name: string): Date | null {
  return column(row, name) == null ? null : date(row, name);
}
