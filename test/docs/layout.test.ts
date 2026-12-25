import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Keeps the "Layout and dependency direction" table in AGENTS.md true: every
// directory under src/ has a row and a README, and no module imports what its
// row does not allow.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC = join(ROOT, "src");

/** What a row allows a module to import from one other module. */
type Access = "types" | "any";

interface Row {
  readonly anything: boolean;
  readonly allowed: ReadonlyMap<string, Access>;
}

/** Parses the fenced layout table: `src/<module>  <description>  -> <dependencies>`. */
function layoutRows(agents: string): Map<string, Row> {
  const section = /## Layout and dependency direction\s+```[^\n]*\n([\s\S]*?)\n```/u.exec(agents);
  assert.ok(section, "AGENTS.md has no fenced table under 'Layout and dependency direction'");
  const rows = new Map<string, Row>();
  for (const line of (section[1] ?? "").split(/\r?\n/u)) {
    const row = /^src\/([a-z0-9-]+)\s.*->\s*(.+?)\s*$/u.exec(line);
    if (row === null) continue;
    const dependencies = row[2] ?? "";
    const allowed = new Map<string, Access>();
    // "core (types), util" -> core: types, util: any. Commas inside brackets do not split.
    for (const part of dependencies.split(/,(?![^(]*\))/u)) {
      const dependency = /^\s*([a-z0-9-]+)\s*(?:\(([^)]*)\))?\s*$/u.exec(part);
      if (dependency === null) continue;
      allowed.set(dependency[1] ?? "", dependency[2]?.trim() === "types" ? "types" : "any");
    }
    rows.set(row[1] ?? "", { anything: dependencies.trim() === "anything", allowed });
  }
  return rows;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

interface CrossImport {
  readonly from: string;
  readonly to: string;
  /** Path inside the imported module, such as `types.js` or `types/job.js`. */
  readonly target: string;
  readonly typeOnly: boolean;
}

/** Every import or re-export in a module that reaches into another module under src/. */
function crossImports(module: string): CrossImport[] {
  const found: CrossImport[] = [];
  const statement = /^(?:import|export)\s+(type\s)?[^;"']*?from\s+"((?:\.\.\/)+[^"]+)"/gmu;
  const dynamic = /import\(\s*"((?:\.\.\/)+[^"]+)"\s*\)/gu;
  for (const file of sourceFiles(join(SRC, module))) {
    const inModule = file.slice(join(SRC, module).length + 1).split(/[\\/]/u);
    const text = readFileSync(file, "utf8");
    const record = (specifier: string, typeOnly: boolean): void => {
      // Resolve the specifier against the file's directory, as path segments below src/.
      const segments = [module, ...inModule.slice(0, -1)];
      for (const part of specifier.split("/")) {
        if (part === "..") segments.pop();
        else if (part !== ".") segments.push(part);
      }
      const [to = "", ...rest] = segments;
      if (to !== module) found.push({ from: module, to, target: rest.join("/"), typeOnly });
    };
    for (const match of text.matchAll(statement)) record(match[2] ?? "", match[1] !== undefined);
    for (const match of text.matchAll(dynamic)) record(match[1] ?? "", false);
  }
  return found;
}

const isContract = (target: string): boolean =>
  target === "types.js" || target.startsWith("types/");

describe("AGENTS.md layout table", () => {
  const rows = layoutRows(readFileSync(join(ROOT, "AGENTS.md"), "utf8"));
  const modules = readdirSync(SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  it("has a row for every directory under src/ and no row for a missing one", () => {
    assert.deepEqual([...rows.keys()].sort(), modules);
  });

  it("finds a README in every directory under src/", () => {
    const missing = modules.filter((module) => !existsSync(join(SRC, module, "README.md")));
    assert.deepEqual(missing, []);
  });

  it("names only real modules as dependencies", () => {
    const unknown = [...rows].flatMap(([module, row]) =>
      [...row.allowed.keys()]
        .filter((dependency) => !["nothing", "anything", ...modules].includes(dependency))
        .map((dependency) => `${module} -> ${dependency}`),
    );
    assert.deepEqual(unknown, []);
  });

  it("allows every import between modules that the code makes", () => {
    const violations: string[] = [];
    for (const module of modules) {
      const row = rows.get(module);
      if (row === undefined || row.anything) continue;
      for (const found of crossImports(module)) {
        const access = row.allowed.get(found.to);
        const ok =
          access === "any" || (access === "types" && (found.typeOnly || isContract(found.target)));
        if (!ok) {
          violations.push(
            `src/${module} imports src/${found.to}/${found.target}${found.typeOnly ? " (type)" : ""}`,
          );
        }
      }
    }
    assert.deepEqual([...new Set(violations)].sort(), []);
  });

  it("has no cycle between modules", () => {
    const cycles: string[] = [];
    const visit = (module: string, path: readonly string[]): void => {
      if (path.includes(module)) {
        cycles.push([...path.slice(path.indexOf(module)), module].join(" -> "));
        return;
      }
      const row = rows.get(module);
      if (row === undefined || row.anything) return;
      for (const dependency of row.allowed.keys()) visit(dependency, [...path, module]);
    };
    for (const module of modules) visit(module, []);
    assert.deepEqual(cycles, []);
  });
});

describe("examples index", () => {
  const examples = join(ROOT, "examples");

  function files(dir: string, prefix: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) return files(join(dir, entry.name), name);
      return entry.name === "README.md" ? [] : [name];
    });
  }

  it("links every example file from examples/README.md", () => {
    const index = readFileSync(join(examples, "README.md"), "utf8");
    const linked = new Set([...index.matchAll(/\]\(([^)\s]+)\)/gu)].map((match) => match[1] ?? ""));
    const unlisted = files(examples, "").filter((name) => !linked.has(name));
    assert.deepEqual(unlisted, []);
  });
});
