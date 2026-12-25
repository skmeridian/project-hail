import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  STATUS_DATA_PATH,
  STATUS_PAGE_PATH,
  allRows,
  checkStatusData,
  coverage,
  parseStatusData,
  renderStatusPage,
} from "../../scripts/status/render.js";
import type { StatusData } from "../../scripts/status/render.js";
import { COMMANDS } from "../../src/cli/run.js";
import type { JobKind } from "../../src/core/types.js";
import { HANDLER_FACTORIES, UNHANDLED_REASON } from "../../src/pipeline/handlers/registry.js";
import { bundledAdapterNames } from "../../src/runners/adapters/index.js";
import { AUDIT_PRESETS } from "../../src/security/vuln/presets.js";

// Keeps docs/status.md, the verification status page, true: it is generated
// from docs/status.data.json, every claim names evidence that exists, and
// everything of the kinds listed below that is in the tree has a row.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const at = (path: string): string => join(ROOT, ...path.split("/"));
const exists = (path: string): boolean => existsSync(at(path));

function load(): StatusData {
  const parsed = parseStatusData(JSON.parse(readFileSync(at(STATUS_DATA_PATH), "utf8")));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("\n"));
  return parsed.data;
}

function entries(path: string, kind: "dir" | "ts"): string[] {
  return readdirSync(at(path), { withFileTypes: true })
    .filter((entry) =>
      kind === "dir" ? entry.isDirectory() : entry.isFile() && entry.name.endsWith(".ts"),
    )
    .map((entry) => entry.name);
}

/** Whether the registered handler of a job kind is still the placeholder. */
async function isPlaceholder(kind: JobKind): Promise<boolean> {
  try {
    // The placeholder touches nothing but the log; a real handler needs its dependencies.
    const handler = HANDLER_FACTORIES[kind]({} as never);
    const outcome = await handler({ log: { event: () => undefined } } as never);
    return outcome.kind !== "done" && "reason" in outcome && outcome.reason === UNHANDLED_REASON;
  } catch {
    return false;
  }
}

/** What the tree holds, as the `covers` keys a row must account for. */
function treeItems(): string[] {
  return [
    ...entries("src/forge", "dir")
      .filter((name) => name !== "types")
      .map((name) => `forge:${name}`),
    ...bundledAdapterNames().map((name) => `adapter:${name}`),
    ...COMMANDS.map((command) => `command:${command.path.join(" ")}`),
    ...(Object.keys(HANDLER_FACTORIES) as JobKind[]).map((kind) => `job:${kind}`),
    ...entries("src/secrets/providers", "ts").map((name) => `secrets:${name}`),
    ...entries("src/observability", "ts").map((name) => `observability:${name}`),
    ...Object.keys(AUDIT_PRESETS).map((id) => `vuln-format:${id}`),
    ...entries("deploy", "dir").map((name) => `deploy:${name}`),
  ];
}

const sample: StatusData = {
  asOf: "2026-01-02",
  levels: [
    { id: "live", name: "Live", meaning: "m" },
    { id: "integration", name: "Integration", meaning: "m" },
    { id: "unit", name: "Unit", meaning: "m" },
    { id: "docs", name: "Docs", meaning: "m" },
    { id: "not-built", name: "Not built", meaning: "m" },
  ],
  summary: ["s"],
  sections: [
    {
      id: "widgets",
      title: "Widgets",
      intro: "i",
      rows: [
        {
          item: "Widget a|b",
          level: "unit",
          wired: "no",
          date: "2026-01-01",
          evidence: ["test/widget.test.ts"],
          limits: "",
          covers: [],
        },
      ],
    },
  ],
};

function withRow(change: Partial<StatusData["sections"][number]["rows"][number]>): StatusData {
  const [section] = sample.sections;
  assert.ok(section);
  const [row] = section.rows;
  assert.ok(row);
  return { ...sample, sections: [{ ...section, rows: [{ ...row, ...change }] }] };
}

describe("verification status rules", () => {
  const all = (): boolean => true;

  it("accepts a row whose evidence exists", () => {
    assert.deepEqual(checkStatusData(sample, all), []);
  });

  it("refuses a link to a file that does not exist", () => {
    const problems = checkStatusData(sample, () => false);
    assert.match(problems.join("\n"), /links to "test\/widget\.test\.ts", which does not exist/u);
  });

  it("refuses a tested level that names no test file", () => {
    for (const level of ["integration", "unit"] as const) {
      const problems = checkStatusData(withRow({ level, evidence: ["docs/widgets.md"] }), all);
      assert.match(problems.join("\n"), /claims a tested level without naming a test file/u);
    }
  });

  it("refuses a Live-verified or Integration-tested row with no evidence file", () => {
    for (const level of ["live", "integration"] as const) {
      const problems = checkStatusData(withRow({ level, evidence: [], limits: "x" }), all);
      assert.match(problems.join("\n"), /names no evidence file/u);
    }
  });

  it("makes a Live-verified row say what was run", () => {
    const problems = checkStatusData(withRow({ level: "live", evidence: ["docs/run.md"] }), all);
    assert.match(problems.join("\n"), /must say which system, when, and read-only or not/u);
  });

  it("refuses an evidence path that leaves the repository, and a date in the future", () => {
    const outside = checkStatusData(withRow({ evidence: ["../elsewhere/x.test.ts"] }), all);
    assert.match(outside.join("\n"), /must be a repository-relative path/u);
    const late = checkStatusData(withRow({ date: "2026-01-03" }), all);
    assert.match(late.join("\n"), /dated after the page's own date/u);
  });

  it("refuses two rows that cover the same tree item", () => {
    const [section] = sample.sections;
    assert.ok(section);
    const [row] = section.rows;
    assert.ok(row);
    const twice: StatusData = {
      ...sample,
      sections: [
        {
          ...section,
          rows: [
            { ...row, covers: ["forge:widgets"] },
            { ...row, item: "Other", covers: ["forge:widgets"] },
          ],
        },
      ],
    };
    assert.match(checkStatusData(twice, all).join("\n"), /another row already covers/u);
  });

  it("refuses unknown keys, unknown levels and missing fields in the data file", () => {
    const bad = parseStatusData({
      asOf: "2026-01-02",
      levels: [],
      summary: [],
      extra: 1,
      sections: [{ id: "a", title: "A", intro: "i", rows: [{ item: "x", level: "proven" }] }],
    });
    assert.ok(!bad.ok);
    assert.match(bad.problems.join("\n"), /unknown key "extra"/u);
    assert.match(bad.problems.join("\n"), /level must be one of/u);
  });

  it("renders every row, escapes a pipe and links evidence relative to docs/", () => {
    const page = renderStatusPage(sample);
    assert.match(page, /Widget a\\\|b/u);
    assert.ok(page.includes("[test/widget.test.ts](../test/widget.test.ts)"));
    assert.ok(renderStatusPage(withRow({ evidence: ["docs/a.md"] })).includes("[docs/a.md](a.md)"));
  });
});

describe("verification status page", () => {
  const data = load();
  const covered = coverage(data);

  it("keeps every rule: evidence exists, tested levels name a test", () => {
    assert.deepEqual(checkStatusData(data, exists), []);
  });

  it("is exactly what the data renders to", () => {
    const page = readFileSync(at(STATUS_PAGE_PATH), "utf8").replace(/\r\n/gu, "\n");
    assert.equal(
      page,
      renderStatusPage(data),
      `${STATUS_PAGE_PATH} and ${STATUS_DATA_PATH} disagree; run \`pnpm status:write\``,
    );
  });

  it("has a row for every forge, bundled adapter, command, job kind, secrets provider, observability file, audit format and deploy directory in the tree", () => {
    const missing = treeItems().filter((key) => !covered.has(key));
    assert.deepEqual(missing, [], "add a row (or a `covers` entry) to docs/status.data.json");
  });

  it("has no row for something that is no longer in the tree", () => {
    const tree = new Set(treeItems());
    const stale = [...covered.keys()].filter(
      (key) => !key.startsWith("planned-command:") && !tree.has(key),
    );
    assert.deepEqual(stale, []);
  });

  it("lists a command as planned only while it does not exist, and as built only at a tested level", () => {
    const words = new Set(COMMANDS.flatMap((command) => [command.path[0], command.path.join(" ")]));
    const wrong = [...covered.keys()]
      .filter((key) => key.startsWith("planned-command:"))
      .filter((key) => words.has(key.slice("planned-command:".length)));
    assert.deepEqual(wrong, [], "these commands exist now: give them a `command:` row");
    for (const command of COMMANDS) {
      const row = covered.get(`command:${command.path.join(" ")}`);
      assert.ok(row);
      assert.notEqual(row.level, "not-built", row.item);
      assert.equal(row.wired, "yes", row.item);
    }
  });

  it("calls a job handler not built exactly while its handler is the placeholder", async () => {
    for (const kind of Object.keys(HANDLER_FACTORIES) as JobKind[]) {
      const row = covered.get(`job:${kind}`);
      assert.ok(row, kind);
      assert.equal(
        row.level === "not-built",
        await isPlaceholder(kind),
        `the handler of "${kind}" and its status row disagree: "${row.item}"`,
      );
    }
  });

  it("calls a job handler reachable exactly when `hail worker` registers a real one", async () => {
    // The worker registers HANDLER_FACTORIES as they are, so a kind is reachable unless it is the placeholder.
    for (const kind of Object.keys(HANDLER_FACTORIES) as JobKind[]) {
      const row = covered.get(`job:${kind}`);
      assert.ok(row, kind);
      const expected = (await isPlaceholder(kind)) ? "no" : "yes";
      assert.equal(row.wired, expected, `"${row.item}" handles "${kind}"`);
    }
  });

  it("calls every bundled agent adapter reachable, and no code host but GitHub", () => {
    for (const [key, row] of covered) {
      if (key.startsWith("adapter:")) assert.equal(row.wired, "yes", row.item);
      if (key.startsWith("forge:")) {
        assert.equal(row.wired, key === "forge:github" ? "yes" : "no", row.item);
      }
    }
  });

  it("claims nothing is reachable from the command line beyond what a command reaches", () => {
    // Outside the section that lists commands, "yes" needs a test that goes through a command or its
    // composition. A job handler has the test above.
    const reachable = allRows(data).filter(({ row }) => row.wired === "yes");
    for (const { section, row } of reachable) {
      assert.ok(
        section.id === "cli" ||
          row.covers.some((key) => key.startsWith("job:")) ||
          row.evidence.some((path) => /^test\/(?:cli|e2e)\//u.test(path)),
        row.item,
      );
    }
  });

  it("is linked from the README, the documentation index and the contributing guide", () => {
    assert.ok(readFileSync(at("README.md"), "utf8").includes("](docs/status.md)"));
    assert.ok(readFileSync(at("docs/README.md"), "utf8").includes("](status.md)"));
    assert.ok(readFileSync(at("CONTRIBUTING.md"), "utf8").includes("](docs/status.md)"));
    assert.match(readFileSync(at("AGENTS.md"), "utf8"), /verification status page is true again/u);
  });
});
