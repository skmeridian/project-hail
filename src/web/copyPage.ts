/** The page with the status as text that a person copies for an AI. Pure. No script. */
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import { whole } from "./pageParts.js";

export function copyPage(text: string, footer: Markup): string {
  const title = "Copy for my AI";
  return whole(
    html`<h1>${title}</h1>`,
    html`<p>Copy this text, paste it into any AI, and ask your question.</p>`,
    html`<main>
      <textarea readonly aria-label="The status of Hail as text">${text}</textarea>
      <p><a href="/">All issues and pull requests</a></p>
    </main>`,
    { title, footer },
  );
}
