import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { changesToolSettings, settingsToRead } from "../../src/workspace/toolSettings.js";

type Files = Readonly<Record<string, string>>;

/** Whether a person is asked for a merge that holds `merged` where the base holds `base`. */
function asks(base: Files, merged: Files, links: readonly string[] = []): boolean {
  const files = [...new Set([...Object.keys(base), ...Object.keys(merged)])];
  const changed = new Set(files.filter((file) => base[file] !== merged[file]));
  const texts = settingsToRead(files, changed).map((path) => ({
    ...{ path, base: base[path] ?? null, merged: merged[path] ?? null },
  }));
  return changesToolSettings({ changed, links, texts });
}

const json = (value: unknown): string => JSON.stringify(value);

describe("tool settings: pnpm", () => {
  const WORKSPACE = "packages:\n  - packages/*\ncatalog:\n  widget: ^1.0.0\n";
  const workspace = (more: string): Files => ({ "pnpm-workspace.yaml": `${WORKSPACE}${more}` });

  it("lets the data of a workspace file change", () => {
    for (const merged of [
      "# a comment\r\npackages: [packages/*, tools/*]\r\n",
      "packages:\n  - apps/*\ncatalogs:\n  next:\n    widget: ^2.0.0\n",
      `${WORKSPACE}overrides:\n  gadget: 1.2.3\npatchedDependencies:\n  gadget: patches/gadget.patch\n`,
    ]) {
      const patch = { "patches/gadget.patch": "changed\n" };
      const base = { ...workspace(""), "patches/gadget.patch": "before\n" };
      assert.equal(asks(base, { "pnpm-workspace.yaml": merged, ...patch }), false, merged);
    }
  });

  for (const [what, setting] of [
    ["the default registry", "registry: https://registry.invalid/\n"],
    ["registries", "registries:\n  default: https://registry.invalid/\n"],
    ["named registries", "namedRegistries:\n  work: https://registry.invalid/\n"],
    ["pnpmfiles", "pnpmfile: [tools/hooks.cjs]\n"],
    ["config dependencies", "configDependencies:\n  pnpm-plugin-widget: 1.0.0\n"],
    ["settings from another file", "include:\n  ./settings.yaml: '*'\n"],
    ["what happens for another pnpm version", "pmOnFail: download\n"],
    ["the mirrors for Node.js", "nodeDownloadMirrors:\n  release: https://mirror.invalid/\n"],
    ["who may run build scripts", "allowBuilds:\n  widget: true\n"],
    ["a setting nobody has heard of", "someLaterSetting: true\n"],
    ["a setting through a merge key", "<<: { registry: 'https://registry.invalid/' }\n"],
    ["a setting with an escaped name", '"\\x72egistry": https://registry.invalid/\n'],
  ] as const) {
    it(`asks when ${what} would come from the pull request`, () => {
      assert.equal(asks(workspace(""), workspace(setting)), true);
      assert.equal(asks({}, { "packages/a/pnpm-workspace.yaml": setting }), true);
      // Taking the base's setting away is a choice too.
      assert.equal(asks(workspace(setting), workspace("")), true);
    });
  }

  it("asks when a file that the base's own settings name is changed", () => {
    const named = workspace("pnpmfile: ./tools/Hooks.cjs\n");
    const hooks = (text: string): Files => ({ ...named, "tools/hooks.cjs": text });
    assert.equal(asks(hooks("before"), hooks("changed")), true);
    assert.equal(asks(named, named, ["tools/hooks.cjs"]), true);
    assert.equal(asks({ ...named, "src/a.ts": "1" }, { ...named, "src/a.ts": "2" }), false);
    // Files that `include` names can name further ones.
    const included = { ...workspace("include:\n  ./more.yaml: '*'\n"), "src/a.ts": "1" };
    assert.equal(asks(included, { ...included, "src/a.ts": "2" }), true);
  });

  it("asks when a workspace file cannot be read with certainty", () => {
    for (const text of [
      "packages: [",
      "packages: []\npackages: [a]\n",
      "- a\n",
      "a: 1\n---\nb: 1\n",
    ])
      assert.equal(asks(workspace(""), { "pnpm-workspace.yaml": text }), true, text);
    assert.equal(asks(workspace(""), workspace(""), ["pnpm-workspace.yaml"]), true);
  });

  it("asks when the manifest names another package manager, runtime or install script", () => {
    const manifest = { name: "widgets", packageManager: "pnpm@10.0.0", scripts: { test: "a" } };
    const before = { "package.json": json(manifest) };
    const after = (more: object): Files => ({ "package.json": json({ ...manifest, ...more }) });
    for (const more of [
      { packageManager: "pnpm@10.0.1" },
      { packageManager: undefined },
      { devEngines: { packageManager: { name: "pnpm", version: "^11.0.0" } } },
      { devEngines: { runtime: { name: "node", version: "24" } } },
      { engines: { runtime: { name: "node", version: "24", onFail: "download" } } },
      { pnpm: { configDependencies: { widget: "1.0.0" } } },
      { scripts: { test: "a", prepare: "b" } },
      { volta: { node: "24.0.0" } },
      { volta: { extends: "./versions.json" } },
    ]) {
      assert.equal(asks(before, after(more)), true, json(more));
    }
    for (const more of [
      { dependencies: { gadget: "^1.0.0" }, version: "2.0.0" },
      { engines: { node: ">=22" }, scripts: { test: "b" } },
      { pnpm: { overrides: { gadget: "1.0.0" } } },
    ]) {
      assert.equal(asks(before, after(more)), false, json(more));
    }
    assert.equal(asks({}, { "packages/new/package.json": json({ name: "new" }) }), false);
    assert.equal(asks(before, { "package.json": "{" }), true);
    assert.equal(asks({}, { "package.yaml": "packageManager: pnpm@11.0.0\n" }), true);
    assert.equal(asks({}, { "package.yaml": "name: widgets\n" }), false);
    assert.equal(asks({}, { "package.json5": "{}" }), true);
  });

  it("asks when a merged lockfile pins pnpm or its config dependencies differently", () => {
    const project = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n";
    const locked = (boot: string, rest = project): Files => ({
      "pnpm-lock.yaml": `---\npackages:\n  pnpm@${boot}: {}\n---\n${rest}`,
    });
    assert.equal(asks(locked("11.0.0"), locked("11.0.0", `${project}packages: {}\n`)), false);
    assert.equal(asks(locked("11.0.0"), locked("11.0.1")), true);
    assert.equal(asks({ "pnpm-lock.yaml": project }, locked("11.0.0")), true);
    const alone = { "pnpm-lock.yaml": `${project}    configDependencies: { widget: 1.0.0 }\n` };
    assert.equal(asks({ "pnpm-lock.yaml": project }, alone), true);
  });

  it("asks when a hook file or `.npmrc` is added, in any directory and spelling", () => {
    for (const file of [".npmrc", "packages/a/.npmrc", ".pnpmfile.mjs", ".PNPMFILE.CJS"]) {
      assert.equal(asks({}, { [file]: "x" }), true, file);
    }
  });
});

describe("tool settings: other tools", () => {
  it("asks when a settings file or a manifest that is a program differs", () => {
    for (const file of [
      ...["bunfig.toml", "uv.toml", "poetry.toml", ".python-version", "NuGet.Config"],
      ...["gradle/wrapper/gradle-wrapper.properties", "settings.gradle.kts", "app/build.gradle"],
      ...["Gemfile", ".bundle/config", ".cargo/config.toml", "rust-toolchain.toml"],
      ...[".yarn/releases/yarn.cjs", "yarn.config.cjs", ".env.yarn", ".corepack.env"],
      // Version managers behind the operator's program.
      ...[
        ".tool-versions",
        "mise.toml",
        ".mise.toml",
        "mise.local.toml",
        ".config/mise/config.toml",
      ],
      ...[".mise/config.toml", ".nvmrc", "packages/a/.node-version", ".ruby-version"],
      // .NET, where a project file is a program.
      ...["global.json", "src/A.csproj", "A.fsproj", "A.vbproj", "Directory.Build.props"],
      "build/own.targets",
    ]) {
      assert.equal(asks({ [file]: "before" }, { [file]: "after" }), true, file);
      assert.equal(asks({ [file]: "same" }, { [file]: "same" }), false, file);
    }
    assert.equal(asks({}, {}, [".yarn"]), true);
  });

  it("follows the program that Yarn's settings name", () => {
    const at = (text: string, more = ""): Files => ({
      ".yarnrc.yml": `yarnPath: tools/yarn.cjs\n${more}`,
      "tools/yarn.cjs": text,
    });
    assert.equal(asks(at("before"), at("after")), true);
    assert.equal(asks(at("same"), at("same", "catalog: { gadget: ^1.0.0 }\n")), false);
    assert.equal(asks(at("same"), at("same", "npmRegistryServer: https://r.invalid\n")), true);
  });

  it("compares what is not dependency data in a Python manifest", () => {
    const project = '[project]\nname = "widgets"\ndependencies = [\n  "gadget",\n]\n';
    const uv = '[tool.uv]\nindex-url = "https://registry.invalid/simple"\n';
    const at = (text: string): Files => ({ "pyproject.toml": text });
    const more =
      '[dependency-groups]\ndev = ["gizmo"]\n[tool.poetry.group.dev.dependencies]\na = "1"\n';
    assert.equal(asks(at(project + uv), at(project.replace("gadget", "gizmo") + more + uv)), false);
    for (const table of [
      uv,
      '[[tool.uv.index]]\nurl = "https://registry.invalid"\n',
      '  [ tool . uv ]\nindex-url = "https://registry.invalid"\n',
      '[[tool.poetry.source]]\nname = "a"\n',
      '[build-system]\nbuild-backend = "hook"\nbackend-path = ["."]\n',
      '[tool]\nuv.index-url = "https://registry.invalid"\n',
    ]) {
      assert.equal(asks(at(project), at(project + table)), true, table);
    }
    // Before the first table, and behind a text that looks like a data table.
    const inline = 'tool.uv.index-url = "https://registry.invalid"\n';
    assert.equal(asks(at(project), at(inline + project)), true);
    const text = `[tool.other]\nx = """\n[project]\n"""\n${uv}`;
    assert.equal(asks(at(project), at(project + text)), true);
  });

  it("compares the settings in the manifests of Go and Composer", () => {
    const go = (version: string, rest = ""): Files => ({
      "go.mod": `module w\ngo ${version}\n${rest}`,
    });
    assert.equal(asks(go("1.24"), go("1.24", "require example.invalid/a v1.0.0\n")), false);
    assert.equal(asks(go("1.24"), go("1.25")), true);
    assert.equal(asks(go("1.24"), go("1.24", "toolchain go1.25.1\n")), true);
    const composer = (value: unknown): Files => ({ "composer.json": json(value) });
    assert.equal(asks(composer({}), composer({ require: { "a/b": "1" } })), false);
    for (const key of ["repositories", "config", "scripts"]) {
      assert.equal(asks(composer({}), composer({ [key]: { a: "b" } })), true, key);
    }
  });
});
