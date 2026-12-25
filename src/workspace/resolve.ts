/**
 * Finds the file an import means, from the files, manifests and compiler
 * settings of one tree. Pure. It knows relative paths, `baseUrl` and `paths`,
 * the packages of the repository and the usual `@/` and `~/`; for anything
 * else it can only say whether a file could be meant.
 */
import { isBuiltin } from "node:module";
import path from "node:path";

import { parseLooseJson } from "./imports.js";
import { moduleOf } from "./testChanges.js";

const BUILT = /^(?:dist|build|lib|out|esm|cjs|types)$/u;

/** `sure`: the import means this file. `possible`: it may. */
export type Match = "sure" | "possible" | "no";

export interface Resolver {
  /** Whether an import with this specifier, written in `from`, means the file. */
  match(from: string, specifier: string, file: string): Match;
  /** Whether a computed import, of which only these texts are known, may mean the file. */
  mayMatch(from: string, parts: readonly string[], file: string): boolean;
  /**
   * Whether a manifest shows that the file is used: a program or a script
   * names it, or it is an entry of a package that is published. The entry of
   * a private package is not enough: that package may be a kit for tests.
   */
  isEntry(file: string): boolean;
  /** Every import of the file contains one of these texts: its name, an alias of it, its package. */
  textsOf(file: string): string[];
}

/** How an import writes "the index of this folder" without a name. */
const INDEX_TEXTS = [".", "./", "..", "../"].flatMap((one) => [`"${one}"`, `'${one}'`]);

interface Alias {
  /** The text before and after the `*`; `after` is null for an exact name. */
  readonly before: string;
  readonly after: string | null;
  readonly targets: readonly string[];
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

/** Every string in a value, at any depth. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
}

/** The aliases one compiler configuration sets, with those it takes over from the files it extends. */
function aliasesOf(file: string, texts: ReadonlyMap<string, string>, depth = 0): Alias[] {
  const config = record(parseLooseJson(texts.get(file) ?? ""));
  const options = record(config["compilerOptions"]);
  const baseUrl = options["baseUrl"];
  const base = path.posix.join(
    path.posix.dirname(file),
    typeof baseUrl === "string" ? baseUrl : ".",
  );
  const own = Object.entries(record(options["paths"])).map(([name, targets]): Alias => {
    const star = name.indexOf("*");
    return {
      before: star < 0 ? name : name.slice(0, star),
      after: star < 0 ? null : name.slice(star + 1),
      targets: strings(targets).map((target) => path.posix.join(base, target)),
    };
  });
  own.sort((a, b) => b.before.length - a.before.length);
  if (typeof baseUrl === "string")
    own.push({ before: "", after: "", targets: [path.posix.join(base, "*")] });
  if (depth >= 5) return own;
  const inherited = strings(config["extends"]).flatMap((name) => {
    if (!name.startsWith(".")) return [];
    const target = path.posix.join(path.posix.dirname(file), name);
    const found = texts.has(target) ? target : `${target}.json`;
    return texts.has(found) ? aliasesOf(found, texts, depth + 1) : [];
  });
  return [...own, ...inherited];
}

/** The directories from the one of a file up to the root. */
function* above(file: string): Generator<string> {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    yield dir;
    if (dir === ".") return;
  }
}

/**
 * Builds a {@link Resolver}. `files` are all paths of the tree; `settings`
 * holds the text of every `package.json`, `tsconfig*.json` and
 * `jsconfig.json` among them that could be read.
 */
export function createResolver(
  files: Iterable<string>,
  settings: ReadonlyMap<string, string>,
): Resolver {
  const modules = new Set<string>();
  for (const file of files) modules.add(moduleOf(file));
  const configs = new Map<string, Alias[]>();
  const packages = new Map<string, string>();
  const declared = new Set<string>();
  const manifests: {
    readonly dir: string;
    readonly entries: readonly string[];
    readonly used: readonly string[];
  }[] = [];
  for (const [file, text] of settings) {
    const dir = path.posix.dirname(file);
    if (path.posix.basename(file) !== "package.json") {
      configs.set(dir, [...(configs.get(dir) ?? []), ...aliasesOf(file, settings)]);
      continue;
    }
    const manifest = record(parseLooseJson(text));
    if (typeof manifest["name"] === "string") packages.set(manifest["name"], dir);
    for (const kind of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const name of Object.keys(record(manifest[kind]))) declared.add(name);
    }
    const named = ["main", "module", "types", "typings", "browser", "bin", "exports"];
    const words = strings(manifest["scripts"]).flatMap((command) =>
      command.split(/[\s"'=;&|()]+/u),
    );
    const entries = named.flatMap((key) => strings(manifest[key]));
    const started = [
      ...strings(manifest["bin"]),
      ...words.filter((word) => /\.[cm]?[jt]sx?$/u.test(word)),
    ];
    manifests.push({
      ...{ dir, entries },
      used: manifest["private"] === true ? started : [...entries, ...started],
    });
  }

  /** The module at a path, when the tree has one. */
  const existing = (target: string): string | null => {
    const bare = target.replace(/\/$/u, "");
    const wanted = bare === "." ? "index" : moduleOf(bare);
    if (modules.has(wanted)) return wanted;
    return modules.has(`${target}.json`) ? `${target}.json` : null;
  };

  /** The source a built file comes from: `dist/a.js` is built from `src/a.ts` or `a.ts`. */
  const sourceOf = (dir: string, target: string): string | null => {
    const written = path.posix
      .relative(dir, path.posix.join(dir, target))
      .replace(/\.d(\.[cm]?ts)$/u, "$1");
    for (let parts = written.split("/"); parts.length > 0; parts = parts.slice(1)) {
      const rest = parts.join("/");
      const found =
        existing(path.posix.join(dir, "src", rest)) ?? existing(path.posix.join(dir, rest));
      if (found !== null) return found;
      if (!BUILT.test(parts[0] ?? "")) return null;
    }
    return null;
  };

  const aliased = (from: string, specifier: string): string | null => {
    for (const dir of above(from)) {
      const aliases = configs.get(dir);
      if (aliases === undefined) continue;
      for (const { before, after, targets } of aliases) {
        const fits =
          after === null
            ? specifier === before
            : specifier.startsWith(before) &&
              specifier.endsWith(after) &&
              specifier.length >= before.length + after.length;
        if (!fits) continue;
        const middle = specifier.slice(before.length, specifier.length - (after ?? "").length);
        for (const target of targets) {
          const found = existing(target.replace("*", () => middle));
          if (found !== null) return found;
        }
      }
      break;
    }
    const root = /^(?:@|~|\$lib)\/(.+)$/u.exec(specifier);
    if (root === null) return null;
    const under = specifier.startsWith("$lib") ? ["src/lib"] : ["src", ".", "app"];
    for (const dir of above(from)) {
      for (const one of under) {
        const found = existing(path.posix.join(dir, one, root[1] ?? ""));
        if (found !== null) return found;
      }
    }
    return null;
  };

  const nameOf = (specifier: string): string =>
    specifier
      .split("/")
      .slice(0, specifier.startsWith("@") ? 2 : 1)
      .join("/");

  const isEntryOf = (dir: string, entry: string, wanted: string): boolean => {
    if (!entry.includes("*")) {
      return existing(path.posix.join(dir, entry)) === wanted || sourceOf(dir, entry) === wanted;
    }
    // A pattern that covers the whole package says nothing about a single file.
    const parts = path.posix.join(entry.slice(0, entry.indexOf("*"))).split("/");
    if (parts.length < 2) return false;
    const plain = path.posix.join(dir, parts.join("/"));
    while (BUILT.test(parts[0] ?? "")) parts.shift();
    if (parts.length < 2) return false;
    return (
      wanted.startsWith(plain) || wanted.startsWith(path.posix.join(dir, "src", parts.join("/")))
    );
  };

  /** Whether the bare name of the package in `home` means the module. */
  const isNamedBy = (home: string, wanted: string): boolean =>
    [home, path.posix.join(home, "src"), path.posix.join(home, "index")].includes(wanted) ||
    manifests.some(
      ({ dir, entries }) => dir === home && entries.some((one) => isEntryOf(home, one, wanted)),
    );

  return {
    isEntry: (file) => {
      const wanted = moduleOf(file);
      return manifests.some(({ dir, used }) => used.some((entry) => isEntryOf(dir, entry, wanted)));
    },
    textsOf: (file) => {
      const wanted = moduleOf(file);
      const exact = [...configs.values()]
        .flat()
        .filter(
          ({ after, targets }) => after === null && targets.some((one) => existing(one) === wanted),
        );
      const owned = [...packages].filter(([, home]) => isNamedBy(home, wanted));
      return [
        path.posix.basename(wanted),
        ...exact.map(({ before }) => before),
        ...owned.map(([name]) => name),
        ...(/(?:^|\/)index\.[^/]+$/u.test(file) ? ["index", ...INDEX_TEXTS] : []),
      ];
    },
    match: (from, written, file) => {
      const wanted = moduleOf(file);
      const specifier = written.replace(/\?.*$/u, "");
      if (/^\.{1,2}(?:\/|$)/u.test(specifier)) {
        const target = path.posix.join(path.posix.dirname(from), specifier);
        const found = existing(target);
        if (found !== null) return found === wanted ? "sure" : "no";
        const built = [...above(target)].some(
          (dir) => sourceOf(dir, path.posix.relative(dir, target)) === wanted,
        );
        return built ? "possible" : "no";
      }
      const found = aliased(from, specifier);
      if (found !== null) return found === wanted ? "sure" : "no";
      const name = nameOf(specifier);
      const home = packages.get(name);
      if (home !== undefined) {
        const sub = specifier.slice(name.length + 1);
        if (sub === "") return isNamedBy(home, wanted) ? "sure" : "no";
        const target = existing(path.posix.join(home, sub)) ?? sourceOf(home, sub);
        if (target !== null) return target === wanted ? "sure" : "no";
      } else if (isBuiltin(specifier) || declared.has(name)) return "no";
      // Unknown to the settings that were read. The end of the path is all there is to go by.
      const parts = specifier.split("/");
      const tail = parts.length === 1 ? parts : parts.slice(1);
      const end = moduleOf(tail.join("/")).replace(/^[#@~$]+/u, "");
      return end !== "" && `/${wanted}`.endsWith(`/${end}`) ? "possible" : "no";
    },
    mayMatch: (from, written, file) => {
      const parts = written.filter((part) => part !== "");
      const [first = "", ...rest] = parts;
      const relative = /^\.{1,2}(?:\/|$)/u.test(first);
      let start = relative
        ? path.posix.join(path.posix.dirname(from), first)
        : first.replace(/^(?:[@~]\/|\/)/u, "");
      if (start === "." || start === "./") start = "";
      const known = [start, ...rest].map((part) => part.replace(/\.[cm]?[jt]sx?$/u, ""));
      // Something must be known besides separators and an extension, or every file would do.
      if (!known.some((part) => /[\p{L}\d]/u.test(part.replace(/^\.\w+$/u, "")))) return false;
      const body = known.map((part) => part.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")).join(".*");
      return new RegExp(`${relative ? "^" : "(?:^|[/._-])"}${body}`, "u").test(moduleOf(file));
    },
  };
}
