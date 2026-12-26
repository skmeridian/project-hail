import type { ReviewThread } from "../../forge/types.js";

const MAX_PLACES = 5;

/** Text from the code host for a notice: every character outside a plain set becomes `?`. */
export function plain(text: string, set = /[^A-Za-z0-9._/+-]/gu): string {
  return text.replace(set, "?").slice(0, 160);
}

/**
 * Where the threads are, as `file:line`, for a notice. Pure.
 *
 * Invariant: a path comes from the pull request, so every character outside a
 * plain set becomes `?`; no comment text and no author is named.
 */
export function placesOf(threads: readonly Pick<ReviewThread, "path" | "line">[]): string {
  const places = threads.slice(0, MAX_PLACES).map(({ path, line }) => {
    if (path === null) return "one not tied to a file";
    return `\`${plain(path)}${line === null ? "" : `:${String(line)}`}\``;
  });
  const more = threads.length - places.length;
  return [...places, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
}
