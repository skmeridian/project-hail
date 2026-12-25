import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ruleParamLine,
  ruleReference,
  RULES,
  ruleTableCells,
} from "../../../src/policy/rules/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(path.join(root, "docs", "rules.md"), "utf8").replace(/\r\n/gu, "\n");

/** The text of a `## ` section, without its heading. */
function section(title: string): string {
  const lines = doc.split("\n");
  const start = lines.indexOf(`## ${title}`);
  assert.ok(start >= 0, `docs/rules.md has no "## ${title}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

describe("docs/rules.md", () => {
  const reference = ruleReference();

  it("derives the reference from the catalogue", () => {
    assert.deepEqual(
      reference.map((rule) => rule.id),
      RULES.map((rule) => rule.id),
    );
    const labels = reference.find((rule) => rule.id === "required-labels");
    assert.deepEqual(labels?.params, [
      { name: "labels", default: null, help: "The labels." },
      {
        name: "match",
        default: '"all"',
        help: "`all`: every label must be present. `any`: one is enough.",
      },
    ]);
    for (const rule of reference) {
      for (const param of rule.params) assert.ok(param.help.length > 0, `${rule.id}.${param.name}`);
    }
  });

  it("has a table row for every rule and for nothing else, with the catalogue's values", () => {
    const rows = section("The catalogue")
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .map((line) =>
        line
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim()),
      );
    assert.deepEqual(rows, reference.map(ruleTableCells));
  });

  it("lists every parameter of every rule with its default, and no other", () => {
    const blocks = section("Parameters").split(/^### /mu).slice(1);
    const documented = blocks.map((block) => {
      const [heading = "", ...lines] = block.split("\n");
      return { id: heading.trim(), lines: lines.filter((line) => line.startsWith("- ")) };
    });
    assert.deepEqual(
      documented,
      reference.map((rule) => ({ id: `\`${rule.id}\``, lines: rule.params.map(ruleParamLine) })),
    );
  });

  it("tells the four kinds of rule apart", () => {
    const kinds = section("Four kinds of rule");
    for (const kind of ["Hard invariants", "Optional rules", "Limits", "Policy plugins"]) {
      assert.ok(kinds.includes(`**${kind}**`), kind);
    }
    assert.match(kinds, /No\. Never\./u);
  });
});
