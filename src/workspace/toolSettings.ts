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
  ...[".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js", "package.json5"],
  ...[".yarnrc", "**/.yarn/**", "yarn.config.cjs", ".corepack.env", ".env", ".env.*"],
  "bunfig.toml",
  // Version managers: the operator's program can be a shim that asks these which one to start.
  ...[".tool-versions", ".nvmrc", ".node-version", ".ruby-version", ".java-version"],
  ...["mise.toml", ".mise.toml", "mise.*.toml", ".mise.*.toml", "mise.lock"],
  ...["**/.mise/**", "**/.config/mise/**", "**/mise/config.toml", "**/mise/config.*.toml"],
  // Python
  ...["uv.toml", "poetry.toml", ".python-version", ".python-versions", "setup.py"],
  // Rust, .NET (its project files are programs), Ruby, Gradle
  ...["**/.cargo/config", "**/.cargo/config.toml", "rust-toolchain", "rust-toolchain.toml"],
  ...["nuget.config", "global.json", "*.csproj", "*.fsproj", "*.vbproj", "*.props", "*.targets"],
  ...["**/.bundle/**", "Gemfile", "gems.rb", "*.gemspec"],
  ...["**/gradle/wrapper/**", "gradlew", "gradlew.bat", "gradle.properties"],
  ...["*.gradle", "*.gradle.kts"],
];

type Settings = Readonly<Record<string, unknown>>;

/** A settings file that also holds what a pull request changes for good reasons. */
interface MixedFile {
  readonly is: (file: string) => boolean;
  /** What in the file chooses a program, plugin, hook or registry. Throws when it cannot be read. */
  readonly settings: (text: string) => unknown;
  /** The settings can name files of the repository, relative to this one. */
  readonly namesFiles?: true;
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

/** Tables of `pyproject.toml` that only say what is installed. */
const PYTHON_DATA_TABLE =
  /^\[(?:project|project\.optional-dependencies|dependency-groups|tool\.poetry\.(?:dev-)?dependencies|tool\.poetry\.group\.[\w-]+\.dependencies)\][ \t]*(?:#.*)?$/u;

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
 * Everything but the known data: these tools gain settings with every
 * version, and one that is not known here must not pass.
 */
function workspaceSettings(text: string): Settings {
  const settings = without(yamlMap(text), DATA_KEYS);
  // Settings kept in other files, whose names are only known after reading more of them.
  if ("include" in settings) throw new Error("settings from other files");
  return settings;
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

/**
 * The lines of a `pyproject.toml` outside the tables that are only data.
 * There is no TOML parser here, so a line that starts like a table header
 * ends a data table, also inside a text: more is compared, never less.
 */
function pythonSettings(text: string): string[] {
  let data = false;
  return text.split(/\r?\n/u).filter((line) => {
    const start = line.trim();
    if (start.startsWith("[")) data = PYTHON_DATA_TABLE.test(start);
    return !data && start !== "";
  });
}

const named = (...names: string[]): MixedFile["is"] => pathMatcher(names);

const MIXED_FILES: readonly MixedFile[] = [
  { is: named("pnpm-workspace.yaml"), settings: workspaceSettings, namesFiles: true },
  { is: named(".yarnrc.yml"), settings: workspaceSettings, namesFiles: true },
  { is: named("pnpm-lock.yaml", "pnpm-lock.*.yaml"), settings: lockedTool },
  { is: named("package.json"), settings: (text) => manifestSettings(asMap(JSON.parse(text))) },
  { is: named("package.yaml"), settings: (text) => manifestSettings(yamlMap(text)) },
  {
    is: named("composer.json"),
    settings: (text) =>
      only(asMap(JSON.parse(text)), new Set(["config", "repositories", "scripts"])),
  },
  { is: named("pyproject.toml"), settings: pythonSettings },
  {
    is: named("go.mod", "go.work"),
    settings: (text) => text.split(/\r?\n/u).filter((line) => /^\s*(?:go|toolchain)\b/u.test(line)),
  },
];

const isSettingsFile = pathMatcher(SETTINGS_FILES);
const isAnySettings = (file: string): boolean =>
  isSettingsFile(file) || MIXED_FILES.some(({ is }) => is(file));

/** The files whose text {@link changesToolSettings} needs, of those in the merge or the base. */
export function settingsToRead(
  files: readonly string[],
  changed: ReadonlySet<string>,
): readonly string[] {
  return files.filter((file) =>
    MIXED_FILES.some(({ is, namesFiles }) => is(file) && (changed.has(file) || namesFiles)),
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
 * Whether a merge differs from the base in what chooses the program, the
 * plugins, the hooks or the registries of a package manager. Pure.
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
  const movable = new Set([...changed, ...links].map((file) => file.toLowerCase()));
  return texts.some(({ path: file, base, merged }) => {
    const kind = MIXED_FILES.find(({ is }) => is(file));
    if (kind === undefined) return false;
    const read = (text: string | null): unknown => {
      if (text?.includes("\uFFFD") === true) throw new Error("not UTF-8 text");
      const plain = (text ?? "").replace(/^\uFEFF/u, "");
      return kind.settings(plain === "" && file.toLowerCase().endsWith(".json") ? "{}" : plain);
    };
    try {
      const now = read(merged);
      if (!isDeepStrictEqual(read(base), now)) return true;
      const dir = path.posix.dirname(file);
      return (
        kind.namesFiles === true &&
        textsIn(now).some((name) => {
          const target = path.posix.join(dir, name.replaceAll("\\", "/")).toLowerCase();
          return movable.has(target);
        })
      );
    } catch {
      return true;
    }
  });
}
