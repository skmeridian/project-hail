import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfig as checkWith } from "../../src/config/check.js";
import { toJsonSchema } from "../../src/config/jsonSchema.js";
import { parseConfigText } from "../../src/config/parse.js";
import { configFor } from "../../src/config/resolve.js";
import { REPO_SECTIONS, TOP_LEVEL_KEYS } from "../../src/config/schema/root.js";
import { staffingOf } from "../../src/cli/compose/staffing.js";

const checkConfig = (source: unknown) => checkWith(source, staffingOf);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...parts: string[]): string => readFileSync(path.join(root, ...parts), "utf8");

describe("example configurations", () => {
  const names = readdirSync(path.join(root, "examples")).filter((name) => name.endsWith(".yaml"));

  it("ships the minimal and the full example", () => {
    assert.ok(names.includes("minimal.yaml"));
    assert.ok(names.includes("full.yaml"));
  });

  for (const name of names) {
    it(`${name} is a valid configuration`, () => {
      const config = parseConfigText(read("examples", name));
      assert.ok(Object.keys(config.repos).length > 0);
    });
  }

  it("no example draws a warning from config check, unless its README row says it demonstrates one", () => {
    const rows = read("examples", "README.md").split(/\r?\n/u);
    const trials = ["single-developer.yaml", "try-shadow-mode.yaml"];
    for (const name of names) {
      const row = rows.find((line) => line.startsWith("|") && line.includes(`](${name})`));
      assert.ok(row !== undefined, `${name} has no row in examples/README.md`);
      const check = checkConfig(read("examples", name));
      assert.equal(check.ok, true, name);
      // Only the files for a trial take the weaker guarantee; whoever copies another one has to choose.
      assert.deepEqual(
        check.startProblems.map((problem) => problem.path),
        [
          ...(trials.includes(name) ? [] : ["workspace.accept_detection_only"]),
          // Its settings load, and no build runs such a reviewer yet.
          ...(name === "external-review-agent.yaml" ? ["reviewers.second-opinion.type"] : []),
          ...(name === "external-review-rotation.yaml" ? ["reviewers.local.type"] : []),
        ],
        name,
      );
      if (/demonstrates a warning/iu.test(row)) {
        assert.notEqual(check.warnings.length, 0, `${name} claims a warning and has none`);
      } else {
        assert.deepEqual(check.warnings, [], name);
      }
    }
  });

  it("minimal.yaml relies on defaults for everything but identity, directories, one agent, the allowlist, the mode and a test command", () => {
    const config = parseConfigText(read("examples", "minimal.yaml"));
    assert.deepEqual(Object.keys(config.agents), ["helper"]);
    const repo = configFor(config, "octo-org/widgets");
    assert.deepEqual(repo?.consent, { mode: "auto", label: "bot", on: "bot:on", off: "bot:off" });
    assert.equal(repo?.merge.mode, "direct");
    assert.deepEqual(repo?.roles.fix?.agents, ["helper"]);
  });

  it("full.yaml exercises several forges, rotation, an external reviewer and overrides", () => {
    const config = parseConfigText(read("examples", "full.yaml"));
    assert.equal(Object.keys(config.forges).length, 2);
    assert.ok(Object.values(config.agents).some((agent) => agent.type === "direct" && agent.local));
    const widgets = configFor(config, "octo-org/widgets");
    assert.equal(widgets?.roles.review?.rotate_every_rounds, 1);
    assert.deepEqual(widgets?.external_review.reviewers, ["second-opinion"]);
    assert.notEqual(widgets?.merge.mode, "queue");
    const gadgets = configFor(config, "octo-org/gadgets");
    assert.equal(gadgets?.merge.mode, "manual");
    assert.equal(gadgets?.merge.strategy, "squash", "inherited from defaults");
    const gears = configFor(config, "octo-group/tools/gears");
    assert.equal(gears?.forge, "internal");
    assert.deepEqual(gears?.consent, { mode: "reviewer", on: "bot:on", off: "bot:off" });
  });
});

type Schema = { readonly [key: string]: unknown };
const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Every property name that can appear anywhere under a JSON Schema node,
 * following references into the shared definitions.
 */
function keysUnder(
  node: unknown,
  defs: Schema,
  found = new Set<string>(),
  visited = new Set<string>(),
): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) keysUnder(item, defs, found, visited);
  } else if (isSchema(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        const name = value.replace("#/$defs/", "");
        assert.ok(name in defs, `unresolved reference ${value}`);
        if (!visited.has(name)) {
          visited.add(name);
          keysUnder(defs[name], defs, found, visited);
        }
      } else if (key === "properties" && isSchema(value)) {
        for (const [name, child] of Object.entries(value)) {
          found.add(name);
          keysUnder(child, defs, found, visited);
        }
      } else if (key !== "default" && key !== "enum" && key !== "const") {
        keysUnder(value, defs, found, visited);
      }
    }
  }
  return found;
}

/** The text of the section whose heading is the backticked name, up to the next heading of the same or a higher level. */
function section(doc: string, level: "##" | "###", name: string): string | null {
  const lines = doc.split(/\r?\n/u);
  const start = lines.indexOf(`${level} \`${name}\``);
  if (start < 0) return null;
  const stop = level === "##" ? /^## /u : /^###? /u;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => stop.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

describe("docs/configuration.md", () => {
  const doc = read("docs", "configuration.md");
  const schema = toJsonSchema();
  const top = isSchema(schema["properties"]) ? schema["properties"] : {};
  const defs = isSchema(schema["$defs"]) ? schema["$defs"] : {};
  const defaults =
    isSchema(top["defaults"]) && isSchema(top["defaults"]["properties"])
      ? top["defaults"]["properties"]
      : {};

  it("has a section for every top-level key that names every setting in it", () => {
    for (const key of TOP_LEVEL_KEYS) {
      const text = section(doc, "##", key);
      assert.ok(text !== null, `no "## \`${key}\`" section`);
      if (key === "defaults" || key === "repos") continue;
      const names = keysUnder(top[key], defs);
      if (key !== "version" && key !== "default_forge")
        assert.ok(names.size > 0, `${key}: no settings found`);
      for (const name of names) {
        assert.ok(
          text.includes(`\`${name}`) || text.includes(`.${name}\``),
          `${key}: \`${name}\` is not documented`,
        );
      }
    }
    for (const name of ["forge", "enabled"])
      assert.ok(section(doc, "##", "repos")?.includes(`\`${name}\``));
  });

  it("has a section for every per-repository section that names every setting in it", () => {
    for (const key of REPO_SECTIONS) {
      const text = section(doc, "###", key);
      assert.ok(text !== null, `no "### \`${key}\`" section`);
      const names = keysUnder(defaults[key], defs);
      assert.ok(names.size > 0, `${key}: no settings found`);
      for (const name of names) {
        assert.ok(
          text.includes(`\`${name}`) || text.includes(`.${name}\``),
          `${key}: \`${name}\` is not documented`,
        );
      }
    }
  });

  it("documents no top-level key that does not exist", () => {
    const documented = [...doc.matchAll(/^## `([^`]+)`$/gmu)].map((match) => match[1]);
    assert.deepEqual(documented.sort(), [...TOP_LEVEL_KEYS].sort());
  });

  it("documents the environment variables the loader reads", () => {
    for (const name of ["HAIL_CONFIG", "HAIL_CONFIG_FILE", "base64"]) assert.ok(doc.includes(name));
  });
});

describe("the published JSON Schema", () => {
  it("is the one the code generates (run `pnpm schema:write` after a schema change)", () => {
    const published = JSON.parse(read("schema", "hail.config.schema.json")) as unknown;
    assert.deepEqual(published, JSON.parse(JSON.stringify(toJsonSchema())));
  });

  it("is strict and describes the file as written", () => {
    const schema = toJsonSchema();
    assert.equal(schema["additionalProperties"], false);
    assert.deepEqual(schema["required"], ["version", "forges", "agents", "repos"]);
    assert.equal(schema["$schema"], "https://json-schema.org/draft/2020-12/schema");
  });
});
