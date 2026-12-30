/** The pages to move one issue or pull request in the line. Pure. */
import { givenPlaceSentence } from "../core/issueStatus.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import type { OrderEntry, SiteOrder } from "./changeMessage.js";
import { WHAT, itemLink, whole } from "./pageParts.js";

const TITLE = "Change its place in line";
const EFFECT = html`<p>
  Work that is running goes on. What waits for another one still waits. “Not now” also keeps a pull
  request from being merged.
</p>`;

/** Whether two orders say the same, however they were written down. */
export const samePlace = (one: SiteOrder | null, other: SiteOrder | null): boolean =>
  one?.kind === other?.kind && one?.position === other?.position;

/** Whether nothing is left to move: Hail would refuse it. */
export const isOver = (entry: SnapshotEntry): boolean =>
  ["done", "stopped", "merged", "closed"].includes(entry.state);

/** The entry an order is about, or undefined: not in the report. */
export function orderedEntry(
  snapshot: StatusSnapshot,
  { repo, kind, number }: Pick<OrderEntry, "repo" | "kind" | "number">,
): SnapshotEntry | undefined {
  const { entries }: { readonly entries: readonly SnapshotEntry[] } =
    kind === "issue" ? snapshot.issues : snapshot.pullRequests;
  return entries.find((entry) => entry.repository === repo && entry.number === number);
}

export function placeWords(place: SiteOrder | null): string {
  if (place === null) return "automatic order";
  if (place.kind === "position") return `position ${String(place.position)}`;
  return place.kind === "next" ? "next" : "not now";
}

const placeNow = (place: SiteOrder | null): string =>
  givenPlaceSentence(place) ?? "Nobody moved it. Hail goes by its rules.";

export const orderTitle = ({ kind, repo, number }: OrderEntry): string =>
  `${WHAT[kind]} ${repo}#${String(number)}`;

/** Where a person chooses the place. */
export function placeForm(entry: SnapshotEntry, footer?: Markup): string {
  const { repository, kind, number, order } = entry;
  const choice = (value: string, words: string, more: Markup | null = null): Markup =>
    html`<p>
      <label><input type="radio" name="choice" value="${value}" required /> ${words}</label> ${more}
    </p>`;
  return whole(
    html`<h1>${TITLE}</h1>`,
    html`<p>${orderTitle({ repo: repository, kind, number, seen: order, to: order })}</p>
      <p>${placeNow(order)}</p>`,
    html`<main>
      <form method="post" action="/settings/place">
        <input type="hidden" name="repo" value="${repository}" />
        <input type="hidden" name="kind" value="${kind}" />
        <input type="hidden" name="number" value="${String(number)}" />
        <input type="hidden" name="seen" value="${placeWords(order)}" />
        ${choice("next", "Do this next")}
        ${choice(
          "position",
          "At this position:",
          html`<input type="number" name="position" min="1" max="1000" aria-label="Position" />`,
        )}
        ${choice("not-now", "Not now")} ${choice("automatic", "Back to the automatic order")}
        ${EFFECT}
        <p><button type="submit">Show what changes</button></p>
      </form>
      <p>${itemLink(repository, kind, number, "Back")}</p>
    </main>`,
    { title: TITLE, footer },
  );
}

/** What the form asks for. Undefined: no place was chosen, or none that exists. */
export function readPlace(fields: URLSearchParams): SiteOrder | null | undefined {
  const position = fields.get("position") ?? "";
  switch (fields.get("choice")) {
    case "next":
      return { kind: "next", position: null };
    case "not-now":
      return { kind: "not-now", position: null };
    case "automatic":
      return null;
    case "position":
      if (!/^(?:[1-9]\d{0,2}|1000)$/u.test(position)) return undefined;
      return { kind: "position", position: Number(position) };
    default:
      return undefined;
  }
}

/** The page that asks once more. */
export function movePage(
  entry: OrderEntry,
  { draftText, footer }: { readonly draftText: string; readonly footer?: Markup },
): string {
  const { repo, kind, number, seen, to } = entry;
  return whole(
    html`<h1>What changes</h1>`,
    html`<p>${orderTitle(entry)}</p>`,
    html`<main>
      <p>Now: ${placeWords(seen)}</p>
      <p>Then: <strong>${placeWords(to)}</strong></p>
      ${
        samePlace(seen, to)
          ? html`<p>That is how it is already.</p>`
          : html`${EFFECT}
              <form method="post" action="/settings/confirm">
                <input type="hidden" name="draft" value="${draftText}" />
                <button type="submit">Change it</button>
              </form>`
      }
      <p>${itemLink(repo, kind, number, "Back")}</p>
    </main>`,
    { title: "What changes", footer },
  );
}
