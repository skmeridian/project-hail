/** The style of the status page, and the policy that allows this style and nothing else. */
import { createHash } from "node:crypto";

import { html } from "../util/html.js";

/** The element as a whole. Its text has no sign that would be escaped or that a browser changes. */
export const STATUS_PAGE_STYLE = html`<style>
  :root {
    color-scheme: light dark;
    --line: #d5d8dc;
    --soft: #5b6470;
    --page: #f6f7f8;
    --card: #fff;
    --text: #1b1f24;
    --person: #b3421a;
    --now: #1f6f43;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --line: #343a42;
      --soft: #a3adb8;
      --page: #14171a;
      --card: #1d2125;
      --text: #e8ebee;
      --person: #f0906a;
      --now: #6fcf97;
    }
  }
  * {
    box-sizing: border-box;
  }
  body {
    margin: 0 auto;
    max-width: 60rem;
    padding: 1rem;
    background: var(--page);
    color: var(--text);
    font:
      1rem/1.5 system-ui,
      sans-serif;
    overflow-wrap: anywhere;
  }
  h1 {
    margin: 0;
    font-size: 1.5rem;
  }
  h2 {
    margin: 1.5rem 0 0.5rem;
    font-size: 1.15rem;
  }
  h3 {
    margin: 0;
    font-size: 1rem;
  }
  p {
    margin: 0.25rem 0;
  }
  a {
    color: inherit;
  }
  .count,
  .note,
  .state,
  dt {
    color: var(--soft);
  }
  .state strong {
    color: var(--text);
  }
  .person .state strong {
    color: var(--person);
  }
  .now .state strong {
    color: var(--now);
  }
  .warning {
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--person);
    border-radius: 0.5rem;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  nav ul {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin-top: 0.75rem;
  }
  nav a {
    display: inline-block;
    padding: 0.35rem 0;
  }
  nav a[aria-current] {
    font-weight: 700;
    text-decoration: none;
  }
  .cards {
    display: grid;
    gap: 0.75rem;
  }
  .card {
    padding: 0.75rem 1rem;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 0.5rem;
  }
  .card.person {
    border-left: 0.3rem solid var(--person);
  }
  .card.now {
    border-left: 0.3rem solid var(--now);
  }
  dl {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1.5rem;
    margin: 0.5rem 0 0;
    font-size: 0.9rem;
  }
  dl div {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.4rem;
  }
  dd {
    margin: 0;
  }
  code {
    padding: 0.1rem 0.35rem;
    border: 1px solid var(--line);
    border-radius: 0.25rem;
    user-select: all;
  }
  textarea {
    width: 100%;
    height: 60vh;
    padding: 0.75rem;
    background: var(--card);
    color: var(--text);
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    font: inherit;
    font-size: 16px;
  }
  input,
  select {
    max-width: 100%;
    min-height: 2.75rem;
    padding: 0.5rem;
    background: var(--card);
    color: var(--text);
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    font: inherit;
    font-size: 16px;
  }
  input[type="radio"] {
    width: 1.5rem;
    min-height: 1.5rem;
    margin: 0 0.5rem 0 0;
  }
  form {
    display: grid;
    gap: 0.75rem;
  }
  form label {
    display: grid;
    gap: 0.25rem;
    margin: 0.4rem 0;
  }
  form label:has(input[type="radio"]) {
    display: flex;
    align-items: center;
    min-height: 2.75rem;
    margin: 0;
  }
  fieldset {
    min-width: 0;
    padding: 0.5rem;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
  }
  button {
    min-height: 2.75rem;
    padding: 0.5rem 0.75rem;
    font: inherit;
    font-size: 16px;
  }
  .runs {
    width: 100%;
    margin: 0.5rem 0;
    border-collapse: collapse;
  }
  .runs th,
  .runs td {
    padding: 0.35rem;
    border: 1px solid var(--line);
    text-align: left;
    vertical-align: top;
  }
  @media (max-width: 40rem) {
    .runs thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
    }
    .runs,
    .runs tbody,
    .runs tr,
    .runs td {
      display: block;
      width: 100%;
    }
    .runs tr {
      margin: 0.75rem 0;
      padding: 0.5rem;
      border: 1px solid var(--line);
      border-radius: 0.5rem;
    }
    .runs td {
      display: grid;
      grid-template-columns: 6rem minmax(0, 1fr);
      gap: 0.5rem;
      border: 0;
    }
    .runs td::before {
      color: var(--soft);
      content: attr(data-label);
    }
  }
</style>`;

const text = /^<style>([^]*)<\/style>$/u.exec(STATUS_PAGE_STYLE.toString())?.[1] ?? "";
const hash = createHash("sha256").update(text, "utf8").digest("base64");

/** The `Content-Security-Policy` that the page is to be served with. */
export const STATUS_PAGE_CSP = `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
