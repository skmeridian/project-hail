import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { stagesOf } from "../../src/config/stages.js";
import { issuesOf, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";
import { STAGE_COMBINATIONS } from "./reviewStageCases.js";
import type { Stage } from "./reviewStageCases.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...parts: string[]): string => readFileSync(path.join(root, ...parts), "utf8");

/**
 * Exactly what each stage needs and nothing more: no role, reviewer or chain for a stage that is off.
 * The reviewer is another agent than the fixer, because no agent may review its own change by default.
 */
function config(internal: Stage, external: Stage, fixer: boolean, mode: string): Raw {
  const chained = external !== "off";
  const base = minimal(
    chained
      ? {
          reviewers: {
            second: { type: "status-check", check: "second-opinion", source: "app:4242" },
          },
        }
      : {},
  );
  const agents = base["agents"] as Raw;
  return {
    ...base,
    agents: {
      ...agents,
      "second-agent": { ...(agents["helper"] as object), adapter: "other-cli" },
    },
    defaults: {
      trust: (base["defaults"] as Raw)["trust"],
      roles: {
        ...(internal === "off" ? {} : { review: { agents: ["second-agent"] } }),
        ...(fixer ? { fix: { agents: ["helper"] } } : {}),
      },
      review: { internal, external },
      ...(chained ? { external_review: { reviewers: ["second"] } } : {}),
      fix: { enabled: fixer },
      checks: { commands: [{ name: "test", run: ["pnpm", "test"] }] },
      merge: { mode },
    },
  };
}

const CASES = STAGE_COMBINATIONS.flatMap(([internal, external, reviewed]) =>
  [true, false].map((fixer) => ({ internal, external, reviewed, fixer })),
);

describe("the stages of a repository", () => {
  it("covers every review combination with the fixer on and off", () => {
    assert.equal(CASES.length, 18);
  });

  for (const { internal, external, reviewed, fixer } of CASES) {
    const name = `internal ${internal}, external ${external}, fixer ${fixer ? "on" : "off"}`;
    for (const mode of ["manual", "direct", "queue"]) {
      const loads = reviewed || mode === "manual";
      it(`${loads ? "loads" : "is refused, naming one setting"}: ${name}, merge ${mode}`, () => {
        const raw = config(internal, external, fixer, mode);
        if (!loads) {
          const paths = issuesOf(raw).map((issue) => issue.path);
          assert.deepEqual(paths, ["defaults.merge.allow_unreviewed"]);
          return;
        }
        const says = Object.fromEntries(
          stagesOf(widgets(raw)).stages.map(({ stage, does }) => [stage, does]),
        );
        assert.ok(says["internal review"]?.startsWith(`${internal}: `));
        assert.ok(says["external review"]?.startsWith(`${external}: `));
        const reviews = internal !== "off" || external !== "off";
        const off = `off: never runs${reviews ? ", so review findings go to a person" : ""}`;
        assert.equal(says["fixer"], fixer ? "on" : off);
        assert.match(says["merge"] ?? "", mode === "manual" ? /^a person merges/u : /^Hail /u);
        assert.deepEqual(checkConfig(raw).warnings, [], "`--strict` accepts it");
      });
    }
  }

  it("prints the stages of every repository", () => {
    const text = formatConfigCheck(checkConfig(read("examples", "process-mixed.yaml")));
    const block = text.slice(text.indexOf("\nstages:\n"), text.indexOf("\ninstallation:\n"));
    const [, widgetsBlock = "", gadgets = "", gears = ""] = block.split(/\n {2}octo-org\//u);
    assert.match(widgetsBlock, /internal review: required: .*\n.*external review: required: /u);
    assert.match(gadgets, /internal review: required: .*\n.*external review: off: /u);
    assert.match(
      gears,
      /internal review: off: .*\n.*external review: off: .*\n.*fixer: on\n(?:.* scan: .*\n){2}.*merge: a person merges/u,
    );
  });

  it("says when Hail merges without a review, and when a repository is shadowed or off", () => {
    const text = formatConfigCheck(
      checkConfig(
        minimal({
          repos: {
            "octo-org/widgets": { review: { internal: "off" }, merge: { allow_unreviewed: true } },
            "octo-org/gadgets": { mode: "off" },
            "octo-org/gears": { mode: "shadow" },
          },
        }),
      ),
    );
    assert.match(text, /merge: Hail merges, with no review required\n/u);
    assert.match(
      text,
      /octo-org\/gadgets \(off: Hail ignores this repository\)\n {2}octo-org\/gears/u,
    );
    assert.match(text, /octo-org\/gears \(shadow: Hail decides and logs, and writes nothing\)\n/u);
  });

  it("says that reviews and fixes need a worker that takes agent jobs, and only when there are any", () => {
    const advice =
      /NOTE: Reviews and fixes run only on a worker started with --capabilities agent\./u;
    const report = (...stages: Parameters<typeof config>) =>
      formatConfigCheck(checkConfig(config(...stages)));
    assert.match(report("required", "off", false, "manual"), advice);
    assert.match(report("off", "off", true, "manual"), advice);
    const external = report("off", "required", false, "manual");
    assert.doesNotMatch(external, advice);
    assert.match(
      external,
      /NOTE: octo-org\/widgets: only an external review runs here\..* --capabilities agent\./u,
    );
    assert.doesNotMatch(
      report("required", "required", false, "manual"),
      /only an external review/u,
    );
    const off = minimal({ repos: { "octo-org/widgets": { mode: "off" } } });
    assert.doesNotMatch(formatConfigCheck(checkConfig(off)), advice);
  });

  it("says which scans a merge needs, and never calls a scan that is off clean", () => {
    const source = { type: "command", name: "audit", run: ["widget-audit"], format: "npm-audit" };
    const lines = (security: Raw): string[] => {
      const base = minimal();
      const defaults = { ...(base["defaults"] as Raw), security };
      return stagesOf(widgets({ ...base, defaults }))
        .stages.filter(({ stage }) => stage.endsWith("scan"))
        .map(({ does }) => does.split(":")[0] ?? "");
    };
    assert.deepEqual(lines({}), ["on", "off"]);
    assert.deepEqual(lines({ secret_scan: { scan_pull_requests: false } }), ["off", "off"]);
    assert.deepEqual(lines({ vulnerabilities: { sources: [source] } }), ["on", "on"]);
    const text = formatConfigCheck(checkConfig(minimal()));
    assert.match(text, /vulnerability scan: off: .*nothing is scanned/u);
    assert.doesNotMatch(text, /vulnerability scan: .*clean/u);
  });

  it("switching the reviews off leaves consent, limits, checks, security and rules as they were", () => {
    const rest = (raw: Raw) => {
      const { trust, authz, consent, limits, checks, security, rules, gate, sync } = widgets(raw);
      return { trust, authz, consent, limits, checks, security, rules, gate, sync };
    };
    assert.deepEqual(
      rest(config("off", "off", true, "manual")),
      rest(config("required", "required", true, "manual")),
    );
  });
});

describe("docs/stages.md", () => {
  it("has one row per combination, and each row says what the configuration does", () => {
    const rows = read("docs", "stages.md")
      .split(/\r?\n/u)
      .map((line) => line.split("|").map((cell) => cell.trim().replaceAll("`", "")))
      .filter((cells) => ["required", "advisory", "off"].includes(cells[1] ?? ""));
    assert.deepEqual(
      rows.map((cells) => cells.slice(1, 5)),
      CASES.map(({ internal, external, fixer, reviewed }) => [
        internal,
        external,
        fixer ? "on" : "off",
        reviewed ? "yes" : "only with allow_unreviewed",
      ]),
    );
  });
});
