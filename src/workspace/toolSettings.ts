import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parseDocument } from "yaml";

import { pathMatcher } from "./glob.js";

/**
 * Files in which a package manager finds a program, a plugin, a hook, a
 * registry or its environment, and manifests that are programs themselves.
 * Any difference counts.
 */
const SETTINGS_FILES = [
  // npm, pnpm, Yarn, Corepack
  ...[".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js", "package.json5"],
  ...["**/.yarn/**", "yarn.config.cjs", ".corepack.env", ".env", ".env.*"],
  // Version managers: the operator's program can be a shim that asks these which one to start.
  ...[".tool-versions", ".nvmrc", ".node-version", ".ruby-version", ".java-version"],
  ...["mise.toml", ".mise.toml", "mise.*.toml", ".mise.*.toml", "mise.lock"],
  ...["**/.mise/**", "**/.config/mise/**", "**/mise/config.toml", "**/mise/config.*.toml"],
  // Python
  ...[".python-version", ".python-versions", "setup.py", "hatch_build.py"],
  // Rust, .NET (its project files are programs), Ruby, Gradle
  ...["rust-toolchain", "rust-toolchain.toml"],
  ...["global.json", "*.csproj", "*.fsproj", "*.vbproj", "*.props", "*.targets"],
  ...["**/.bundle/**", "Gemfile", "gems.rb", "*.gemspec"],
  ...["**/gradle/wrapper/**", "gradlew", "gradlew.bat"],
  ...["*.gradle", "*.gradle.kts"],
];

type Settings = Readonly<Record<string, unknown>>;

/** A settings file whose text is read. */
interface ReadFile {
  readonly is: (file: string) => boolean;
  /**
   * What in the file chooses a program, plugin, hook or registry, or a
   * dependency from elsewhere. Throws when it cannot be read.
   */
  readonly settings: (text: string) => unknown;
  /** What in the file may name files of the repository. */
  readonly names?: (text: string) => readonly string[];
}

/** Keys of `pnpm-workspace.yaml`, `.yarnrc.yml` and the `pnpm` field that only say what is installed. */
const DATA_KEYS = new Set(["packages", "catalog", "catalogs", "overrides", "patchedDependencies"]);

const MANIFEST_KEYS = [
  ...["packageManager", "packageManagerMigration", "devEngines"],
  ...["dependenciesMeta", "trustedDependencies"],
];

const INSTALL_SCRIPTS = new Set([
  ...["preinstall", "install", "postinstall", "pnpm:devPreinstall", "dependencies"],
  ...["prepublish", "preprepare", "prepare", "postprepare"],
]);

/** Where a manifest of npm, pnpm, Yarn or Bun names versions. */
const DEPENDENCY_KEYS = [
  ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"],
  ...["overrides", "resolutions"],
];

/** Tables of `pyproject.toml` that only say what is installed. */
const PYTHON_DATA_TABLE =
  /^\[(?:project|project\.optional-dependencies|dependency-groups|tool\.poetry\.(?:dev-)?dependencies|tool\.poetry\.group\.[\w-]+\.dependencies)\][ \t]*(?:#.*)?$/u;

/** Tables of a `Pipfile` that only say what is installed. */
const PIPFILE_DATA_TABLE = /^\[(?:dev-)?packages\][ \t]*(?:#.*)?$/u;

/** A Python dependency from an address, a repository or a directory. */
const PYTHON_ELSEWHERE = /:\/\/|\bfile:|\s@\s|\b(?:git|hg|svn|url|path|file)["']?\s*=/u;

function asMap(value: unknown): Settings {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("not a map");
  return Object.fromEntries(Object.entries(value));
}

function yamlMap(text: string): Settings {
  const document = parseDocument(text);
  if (document.errors.length > 0 || document.warnings.length > 0) throw new Error("not plain YAML");
  return asMap(document.toJS());
}

function without(map: Settings, dropped: ReadonlySet<string>): Settings {
  return Object.fromEntries(Object.entries(map).filter(([key]) => !dropped.has(key)));
}

function only(map: Settings, kept: ReadonlySet<string>): Settings {
  return Object.fromEntries(Object.entries(map).filter(([key]) => kept.has(key)));
}

/**
 * The versions in `map` that no registry is asked for: a git address, a
 * tarball, a directory, or a protocol such as `exec:` or `portal:`. A tool may
 * run code of such a package only to learn what it depends on.
 */
function fromElsewhere(map: unknown): unknown[] {
  return Object.entries(asMap(map)).flatMap(([name, version]): unknown[] => {
    if (typeof version !== "string") {
      const inner = fromElsewhere(version);
      return inner.length === 0 ? [] : [[name, inner]];
    }
    const range = version.trim().replace(/^npm:(?:@[^/:\s]+\/)?/u, "");
    const plain =
      /^(?:workspace|catalog):/u.test(range) ||
      (!/[:/\\]|\.(?:tgz|tar|tar\.gz)$/iu.test(range) && !range.startsWith("."));
    return plain ? [] : [[name, version]];
  });
}

/**
 * Everything but the known data: these tools gain settings with every
 * version, and one that is not known here must not pass.
 */
function workspaceSettings(text: string): Settings {
  const settings = without(yamlMap(text), DATA_KEYS);
  // Settings kept in other files, whose names are only known after reading more of them.
  if ("include" in settings) throw new Error("settings from other files");
  return settings;
}

/** The dependencies from elsewhere in the data of a workspace file. */
function workspaceSources(text: string): unknown {
  const all = yamlMap(text);
  return ["catalog", "catalogs", "overrides"].map((key) => fromElsewhere(all[key]));
}

/** The program versions Volta's shims start. They may come from another manifest, which is compared too. */
function voltaSettings(manifest: Settings): Settings {
  const volta = asMap(manifest["volta"]);
  const from = volta["extends"];
  if (from === undefined) return volta;
  if (typeof from === "string" && /(?:^|\/)package\.json$/u.test(from)) return volta;
  throw new Error("settings from another file");
}

function manifestSettings(manifest: Settings): unknown {
  return [
    voltaSettings(manifest),
    only(manifest, new Set(MANIFEST_KEYS)),
    without(asMap(manifest["pnpm"]), DATA_KEYS),
    fromElsewhere(asMap(manifest["pnpm"])["overrides"]),
    DEPENDENCY_KEYS.map((key) => fromElsewhere(manifest[key])),
    asMap(manifest["engines"])["runtime"],
    only(asMap(manifest["scripts"]), INSTALL_SCRIPTS),
  ];
}

/**
 * What a pnpm lockfile says about pnpm itself: every document before the
 * last, and in the last the versions of pnpm and of its config dependencies.
 */
function lockedTool(text: string): unknown {
  const lines = text.split(/\r?\n/u);
  const last = lines.findLastIndex((line) => /^---(?:\s|$)/u.test(line));
  const project = lines.slice(last + 1).join("\n");
  // The project's part can be large. A name in it is written plainly, or with an escape.
  const found = /configDependencies|packageManagerDependencies|\\/u.test(project)
    ? Object.entries(asMap(yamlMap(project)["importers"])).map(([name, importer]) => {
        const kept = new Set(["configDependencies", "packageManagerDependencies"]);
        return [name, only(asMap(importer), kept)] as const;
      })
    : [];
  return [
    lines.slice(0, Math.max(last, 0)).filter((line) => line !== ""),
    found.filter(([, importer]) => Object.keys(importer).length > 0),
  ];
}

const linesOf = (text: string): string[] => text.split(/\r?\n/u);

/**
 * The lines of a TOML manifest outside the tables that are only data, and in
 * these the dependencies from elsewhere. There is no TOML parser here, so a
 * line that starts like a table header ends a data table, also inside a text:
 * more is compared, never less.
 */
function pythonSettings(text: string, dataTable: RegExp): string[] {
  let data = false;
  return linesOf(text).filter((line) => {
    const start = line.trim();
    if (start.startsWith("[")) data = dataTable.test(start);
    return start !== "" && (!data || PYTHON_ELSEWHERE.test(line));
  });
}

/** The options of a requirements file, such as `--index-url` or `-r`, and what comes from no registry. */
function requirementSettings(text: string): string[] {
  return linesOf(text.replace(/\\\r?\n/gu, " "))
    .map((line) => line.replace(/(?:^|\s)#.*$/u, "").trim())
    .filter((line) => /^-|[/\\]|\s--(?!hash\b)/u.test(line) || PYTHON_ELSEWHERE.test(line));
}

/**
 * Every word in the values of a plain settings file: each may be a path. A
 * path with a variable in it cannot be followed.
 */
function wordsIn(text: string): string[] {
  return linesOf(text).flatMap((line) => {
    if (/^\s*[#;[]/u.test(line)) return [];
    const value = line.slice(line.indexOf("=") + 1);
    const followed = (word: string): boolean => word.includes("://") || !/\$.*[/\\]/u.test(word);
    if (!value.split(/[\s"',;]+/u).every(followed)) throw new Error("a path with a variable");
    const words = value.split(/[\s"'=,;<>(){}[\]]+/u);
    return words.filter((word) => !/^[/\\]*$/u.test(word));
  });
}

/** How many brackets a line of TOML opens and does not close, outside its texts and its comment. */
function openBrackets(line: string): number {
  const bare = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/gu, "").replace(/#.*$/u, "");
  return bare.split("[").length - bare.split("]").length;
}

/** The lines of a TOML file whose key matches, each with the lines that its list goes on over. */
function listsOf(text: string, key: RegExp): string[] {
  let open = 0;
  return linesOf(text).filter((line) => {
    const starts = open <= 0 && key.test(line);
    if (starts) open = 0;
    const taken = starts || open > 0;
    if (taken) open += openBrackets(line.slice(starts ? line.indexOf("=") + 1 : 0));
    return taken;
  });
}

/**
 * The directories and files that dependencies of a TOML manifest and its build
 * hooks come from: a tool may run code there. The `path` of any other table is data.
 */
function pathSources(text: string): string[] {
  let table = "";
  return linesOf(text).flatMap((line) => {
    if (/^\s*\[+[^\]=]+\]+\s*(?:#.*)?$/u.test(line)) table = line;
    const isSource = line.includes("{") || /sources|dependencies|packages|hooks/u.test(table);
    const paths = isSource
      ? [...line.matchAll(/\bpath["']?\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)].map(
          ([, double, single]) => double ?? single ?? "",
        )
      : [];
    const urls = line.match(/\bfile:[^\s"',;]+/gu) ?? [];
    const found = [...paths, ...urls];
    if (found.some((name) => /[${\\]/u.test(name))) throw new Error("a path with a variable");
    return found;
  });
}

/** Of a `pyproject.toml`, what names a registry, the program that builds or a source: other paths are data. */
const pythonNames = (text: string): string[] => [
  ...wordsIn(
    listsOf(text, /^\s*(?:backend-path|find-links|[\w.-]*index[\w-]*|url)\s*=/u).join("\n"),
  ),
  ...pathSources(text),
];

const named = (...names: string[]): ReadFile["is"] => pathMatcher(names);

const READ_FILES: readonly ReadFile[] = [
  {
    // Any difference counts, and so does one in a file they name.
    is: named(
      ...[".npmrc", ".yarnrc", "bunfig.toml", "uv.toml", "poetry.toml", "nuget.config"],
      ...["**/.cargo/config", "**/.cargo/config.toml", "gradle.properties"],
    ),
    settings: linesOf,
    names: wordsIn,
  },
  {
    is: named("pnpm-workspace.yaml", ".yarnrc.yml"),
    settings: (text) => [workspaceSettings(text), workspaceSources(text)],
    names: (text) => textsIn(workspaceSettings(text)),
  },
  { is: named("pnpm-lock.yaml", "pnpm-lock.*.yaml"), settings: lockedTool },
  { is: named("package.json"), settings: (text) => manifestSettings(asMap(JSON.parse(text))) },
  { is: named("package.yaml"), settings: (text) => manifestSettings(yamlMap(text)) },
  {
    is: named("composer.json"),
    settings: (text) =>
      only(asMap(JSON.parse(text)), new Set(["config", "repositories", "scripts"])),
  },
  {
    is: named("pyproject.toml"),
    settings: (text) => pythonSettings(text, PYTHON_DATA_TABLE),
    names: pythonNames,
  },
  {
    is: named("Pipfile"),
    settings: (text) => pythonSettings(text, PIPFILE_DATA_TABLE),
    names: pathSources,
  },
  {
    is: named(
      ...["*requirements*.txt", "*requirements*.in", "constraints*.txt"],
      ...["**/requirements/*.txt", "**/requirements/*.in"],
    ),
    settings: requirementSettings,
    names: (text) => wordsIn(requirementSettings(text).join("\n")),
  },
  {
    // `[patch]`, and a table of its own for one dependency, have these keys too.
    is: named("Cargo.toml"),
    settings: (text) =>
      linesOf(text).filter((line) => /\b(?:git|path|registry|registry-index)\s*=/u.test(line)),
  },
  {
    is: named("go.mod", "go.work"),
    settings: (text) => linesOf(text).filter((line) => /^\s*(?:go|toolchain)\b|=>/u.test(line)),
  },
];

const isSettingsFile = pathMatcher(SETTINGS_FILES);
const isAnySettings = (file: string): boolean =>
  isSettingsFile(file) || READ_FILES.some(({ is }) => is(file));

/** The files whose text {@link changesToolSettings} needs, of those in the merge or the base. */
export function settingsToRead(
  files: readonly string[],
  changed: ReadonlySet<string>,
): readonly string[] {
  return files.filter((file) =>
    READ_FILES.some(({ is, names }) => is(file) && (changed.has(file) || names !== undefined)),
  );
}

/** A file on both sides; null where it does not exist. */
export interface SettingsText {
  readonly path: string;
  readonly base: string | null;
  readonly merged: string | null;
}

/** Every text in the settings, also a key: each may name a file. */
function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...textsIn(inner)]);
}

/**
 * Whether `name`, found in the settings file `file`, is one of `paths` or a
 * directory above one. Tools count from the file, from the directory above it
 * (`.cargo/config.toml`) or from the top.
 */
function namesOne(file: string, name: string, paths: readonly string[]): boolean {
  const dir = path.posix.dirname(file);
  const given = name.replaceAll("\\", "/").replace(/^file:(?:\/\/)?/u, "");
  return [dir, path.posix.dirname(dir), "."].some((from) => {
    const target = path.posix.join(from, given).toLowerCase().replace(/\/$/u, "");
    return paths.some(
      // The other way round, a directory in the name can itself be a link.
      (one) =>
        target === "." ||
        one === target ||
        one.startsWith(`${target}/`) ||
        target.startsWith(`${one}/`),
    );
  });
}

/**
 * Whether a merge differs from the base in what chooses the program, the
 * plugins, the hooks or the registries of a package manager, or in a
 * dependency that comes from no registry. Pure.
 *
 * Invariants:
 * - What cannot be read or compared counts as a difference.
 * - A settings file that is a symbolic link counts too: what it names can
 *   change without it.
 * - It covers the tools listed here. For any other tool the answer is
 *   "no difference", which `docs/configuration.md` says.
 */
export function changesToolSettings(merge: {
  /** Paths that differ between the base and the merge. */
  readonly changed: ReadonlySet<string>;
  /** Symbolic links in the merge. */
  readonly links: readonly string[];
  /** The files {@link settingsToRead} names. */
  readonly texts: readonly SettingsText[];
}): boolean {
  const { changed, links, texts } = merge;
  if ([...changed].some(isSettingsFile)) return true;
  if (links.some((link) => isAnySettings(link) || isAnySettings(`${link}/x`))) return true;
  const movable = [...changed, ...links].map((file) => file.toLowerCase());
  return texts.some(({ path: file, base, merged }) => {
    const kind = READ_FILES.find(({ is }) => is(file));
    if (kind === undefined) return false;
    const plain = (text: string | null): string => {
      if (text?.includes("\uFFFD") === true) throw new Error("not UTF-8 text");
      const known = (text ?? "").replace(/^\uFEFF/u, "");
      return known === "" && file.toLowerCase().endsWith(".json") ? "{}" : known;
    };
    const read = (text: string | null): unknown => kind.settings(plain(text));
    try {
      if (!isDeepStrictEqual(read(base), read(merged))) return true;
      return kind.names?.(plain(merged)).some((name) => namesOne(file, name, movable)) === true;
    } catch {
      return true;
    }
  });
}
