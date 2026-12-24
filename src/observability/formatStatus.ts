import type { StatusSnapshot } from "./snapshot.js";

/** Formats a number of seconds as a short age such as `45s`, `12m 5s`, `3h 2m` or `2d 4h`. */
export function formatAge(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${String(days)}d ${String(hours)}h`;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  if (minutes > 0) return `${String(minutes)}m ${String(total % 60)}s`;
  return `${String(total)}s`;
}

/** Formats a byte count in binary units with one decimal, such as `1.5 GiB`. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${String(Math.round(value))} B` : `${value.toFixed(1)} ${units[unit] ?? ""}`;
}

function table(rows: readonly (readonly string[])[], rightAlignFrom: number): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    `  ${row
      .map((cell, index) =>
        index >= rightAlignFrom
          ? cell.padStart(widths[index] ?? 0)
          : cell.padEnd(widths[index] ?? 0),
      )
      .join("  ")}`.trimEnd(),
  );
}

function section<Row>(
  title: string,
  rows: readonly Row[] | null,
  empty: string,
  header: readonly string[],
  cells: (row: Row) => readonly string[],
  rightAlignFrom: number,
): string[] {
  if (rows === null) return [title, "  unavailable (could not be read)"];
  if (rows.length === 0) return [title, `  ${empty}`];
  return [title, ...table([header, ...rows.map(cells)], rightAlignFrom)];
}

/**
 * Renders a snapshot as plain text for `hail status`: the same numbers the
 * database gauges carry, for people with no metrics stack at all.
 *
 * Invariant: a section that could not be read says so; it is never shown as
 * empty. The output has no colour codes and uses `\n` line endings, so it is
 * the same in a terminal, a log and a ticket. Pure.
 */
export function formatStatus(snapshot: StatusSnapshot): string {
  const lines: string[] = [`Hail status at ${snapshot.takenAt.toISOString()}`, ""];
  lines.push(
    ...section(
      "Queue",
      snapshot.queue,
      "empty",
      ["kind", "queued", "claimed", "oldest due"],
      (row) => [
        row.kind,
        String(row.queued),
        String(row.claimed),
        row.oldestAgeSeconds === null ? "-" : formatAge(row.oldestAgeSeconds),
      ],
      1,
    ),
  );
  const lease = snapshot.unreadable.includes("lease")
    ? "unavailable (could not be read)"
    : snapshot.oldestLeaseAgeSeconds === null
      ? "nothing claimed"
      : `${formatAge(snapshot.oldestLeaseAgeSeconds)} ago`;
  lines.push("", `Oldest lease heartbeat: ${lease}`, "");
  lines.push(
    ...section(
      "Parked threads",
      snapshot.parked,
      "none",
      ["reason", "threads"],
      (row) => [row.reason, String(row.threads)],
      1,
    ),
    "",
    ...section(
      "Open breakers",
      snapshot.breakers,
      "none",
      ["scope", "reason", "open"],
      (row) => [row.scope, row.reason, String(row.open)],
      2,
    ),
    "",
    ...section(
      "Resources not yet released",
      snapshot.resources,
      "none",
      ["kind", "state", "count"],
      (row) => [row.kind, row.state, String(row.resources)],
      2,
    ),
    "",
    `Disk free: ${snapshot.diskFreeBytes === null ? "not measured" : formatBytes(snapshot.diskFreeBytes)}`,
  );
  return `${lines.join("\n")}\n`;
}
