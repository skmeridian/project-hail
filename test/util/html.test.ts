import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { html } from "../../src/util/html.js";

describe("html", () => {
  it("escapes every value, in text and in a quoted attribute, also inside a list", () => {
    const bad = `<img src=x onerror='a()'>"&`;
    const safe = "&lt;img src=x onerror=&#39;a()&#39;&gt;&quot;&amp;";
    assert.equal(
      html`<p title="${bad}">${[bad, [bad]]}</p>`.toString(),
      `<p title="${safe}">${safe}${safe}</p>`,
    );
  });

  it("puts in its own markup as it is, once, and leaves out null", () => {
    const inner = html`<b>${"a & b"}</b>`;
    assert.equal(html`<p>${inner}${null}${0}</p>`.toString(), "<p><b>a &amp; b</b>0</p>");
  });
});
