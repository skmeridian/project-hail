/** Markup with every value escaped. Pure. */

/**
 * Markup that {@link html} made. The class is not exported, only its type, so
 * nothing outside this file can declare a string to be safe.
 */
class Markup {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  toString(): string {
    return this.#text;
  }
}
export type { Markup };

/** What may stand in a template. A plain string is always text. */
export type HtmlValue = string | number | null | Markup | readonly HtmlValue[];

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" },
};

function render(value: HtmlValue): string {
  if (value === null) return "";
  if (value instanceof Markup) return value.toString();
  if (typeof value === "string" || typeof value === "number") {
    return String(value).replace(/[&<>"']/gu, (sign) => ENTITIES[sign] ?? "");
  }
  return value.map(render).join("");
}

/** Null leaves nothing. An attribute has to be written in quotes. */
export function html(parts: TemplateStringsArray, ...values: readonly HtmlValue[]): Markup {
  return new Markup(parts.map((part, at) => part + render(values[at] ?? null)).join(""));
}
