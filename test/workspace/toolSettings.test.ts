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

describe("tool settings: files that settings name", () => {
  for (const [what, file, text, named] of [
    [
      "npm's",
      ".npmrc",
      "registry=https://r.invalid/\npnpmfile=tools/hooks.cjs\n",
      "tools/hooks.cjs",
    ],
    ["a nested one", "packages/a/.npmrc", "pnpmfile = ./hooks.cjs", "packages/a/hooks.cjs"],
    ["Yarn 1's", ".yarnrc", 'yarn-path "./tools/yarn.js"\n', "tools/yarn.js"],
    ["Bun's", "bunfig.toml", '[install]\npreload = ["./tools/a.ts"]\n', "tools/a.ts"],
    ["Cargo's", ".cargo/config.toml", '[build]\nrustc-wrapper = "tools/wrap"\n', "tools/wrap"],
    ["a directory in Cargo's", ".cargo/config.toml", 'directory = "vendor"\n', "vendor/a/build.rs"],
    ["NuGet's", "nuget.config", '<add key="own" value="./feed" />\n', "feed/a.nupkg"],
    [
      "pyproject's",
      "pyproject.toml",
      '[build-system]\nbackend-path = ["build"]\n',
      "build/hook.py",
    ],
  ] as const) {
    it(`asks when a file that ${what} settings name is changed`, () => {
      const at = (content: string): Files => ({
        [file]: text,
        [named]: content,
        "src/a.ts": content,
      });
      assert.equal(asks(at("before"), at("after")), true);
      assert.equal(asks({ [file]: text }, { [file]: text }, [named]), true);
      // Another file is none of theirs.
      const other = { [file]: text, "src/a.ts": "before" };
      assert.equal(asks(other, { ...other, "src/a.ts": "after" }), false);
    });
  }

  it("follows a named path through a link, and asks for one with a variable in it", () => {
    const at = { ".npmrc": "pnpmfile=tools/hooks.cjs\n", "src/a.ts": "1" };
    assert.equal(asks(at, at, ["tools"]), true);
    const variable = { ".npmrc": "pnpmfile=${WHERE}/hooks.cjs\n" };
    assert.equal(asks(variable, variable), true);
    const token = { ".npmrc": "//r.invalid/:_authToken=${TOKEN}\n", "src/a.ts": "1" };
    assert.equal(asks(token, { ...token, "src/a.ts": "2" }), false);
  });
});

describe("tool settings: dependencies that come from no registry", () => {
  it("asks in the manifests of npm, pnpm, Yarn and Bun", () => {
    const at = (field: string, version: string): Files => ({
      "package.json": json({ [field]: { gadget: version } }),
    });
    for (const version of [
      ...["git+ssh://host.invalid/a/b.git", "github:octo-org/gadget", "octo-org/gadget#main"],
      ...["exec:./make.js", "file:../gadget", "link:../gadget", "portal:../gadget", "../gadget"],
      ...["https://host.invalid/gadget.tgz", "gadget.tar.gz", "npm:gadget@https://host.invalid/a"],
    ]) {
      for (const field of ["dependencies", "devDependencies", "resolutions", "overrides"]) {
        assert.equal(asks(at(field, "^1.0.0"), at(field, version)), true, version);
      }
      // What the base has already is its own.
      const more = json({ dependencies: { gadget: version, gizmo: "2.0.0" } });
      assert.equal(asks(at("dependencies", version), { "package.json": more }), false, version);
    }
    for (const version of [
      ...["^2.0.0", "~1.2.0", ">=1 <3 || 5.x", "latest", "*", "1.0.0-rc.1+build.5"],
      ...[
        "npm:@octo/gizmo@^1.0.0",
        "npm:gizmo@1",
        "workspace:*",
        "workspace:^",
        "catalog:",
        "catalog:next",
      ],
    ]) {
      assert.equal(asks(at("dependencies", "^1.0.0"), at("dependencies", version)), false, version);
    }
    const nested = { overrides: { gizmo: { gadget: "git://host.invalid/a" } } };
    assert.equal(asks({}, { "package.json": json(nested) }), true);
    assert.equal(asks({}, { "package.json": json({ pnpm: nested }) }), true);
    const catalog = (version: string): Files => ({
      "pnpm-workspace.yaml": `catalogs:\n  next:\n    gadget: ${version}\n`,
    });
    assert.equal(asks(catalog("^1.0.0"), catalog("^2.0.0")), false);
    assert.equal(asks(catalog("^1.0.0"), catalog("file:../gadget")), true);
  });

  it("asks in the manifests of Python, Cargo and Go", () => {
    const py = (line: string): Files => ({
      "pyproject.toml": `[project]\ndependencies = [\n${line}\n]\n`,
    });
    assert.equal(asks(py('"gadget"'), py('"gadget>=2", "gizmo[all]==1.0"')), false);
    for (const line of ['"gadget @ https://host.invalid/a.whl"', '"gadget@file:../gadget"']) {
      assert.equal(asks(py('"gadget"'), py(line)), true, line);
    }
    const poetry = (value: string): Files => ({
      "pyproject.toml": `[tool.poetry.dependencies]\ngadget = ${value}\n`,
    });
    assert.equal(asks(poetry('"^1"'), poetry('{ version = "^2", extras = ["a"] }')), false);
    assert.equal(asks(poetry('"^1"'), poetry('{ git = "https://host.invalid/a" }')), true);
    assert.equal(asks(poetry('"^1"'), poetry('{ path = "../gadget" }')), true);
    const cargo = (value: string): Files => ({
      "Cargo.toml": `[dependencies]\ngadget = ${value}\n`,
    });
    assert.equal(asks(cargo('"1"'), cargo('{ version = "2" }')), false);
    assert.equal(asks(cargo('"1"'), cargo('{ version = "2", registry = "own" }')), true);
    const go = (more: string): Files => ({ "go.mod": `module w\ngo 1.24\n${more}` });
    assert.equal(asks(go(""), go("replace host.invalid/a => ../a\n")), true);
  });
});

describe("tool settings: what Python manifests name", () => {
  const project = (more: string, files: Files): Files => ({
    "pyproject.toml": `[project]\nname = "gadget"\n\n${more}`,
    ...files,
  });
  const changing = (more: string, file: string): boolean =>
    asks(project(more, { [file]: "before\n" }), project(more, { [file]: "after\n" }));

  it("follows a find-links list over several lines", () => {
    const list = '[tool.uv]\nfind-links = [\n  "https://r.invalid/a[1]", # one\n  "wheels",\n]\n';
    assert.equal(changing(list, "wheels/widget.whl"), true);
    assert.equal(changing(list, "docs/widget.md"), false);
    const after = `${list}exclude = ["docs"]\n`;
    assert.equal(changing(after, "docs/widget.md"), false, "the list has ended");
  });

  it("asks for a build hook of hatch, by its usual name and by a name of its own", () => {
    assert.equal(changing("", "hatch_build.py"), true);
    const hook = '[tool.hatch.build.hooks.custom]\npath = "tools/hook.py"\n';
    assert.equal(changing(hook, "tools/hook.py"), true);
    const version = '[tool.hatch.version]\npath = "src/gadget/about.py"\n';
    assert.equal(changing(version, "src/gadget/about.py"), false);
  });

  it("asks when a file of a source in a directory changes", () => {
    for (const source of [
      '[tool.uv.sources]\nwidget = { path = "libs/widget", editable = true }\n',
      '[tool.uv.sources]\nwidget = [\n  { path = "./libs/widget", marker = "x" },\n]\n',
      "[tool.uv.sources.widget]\npath = 'libs/widget'\n",
      '[tool.poetry.dependencies]\nwidget = { path = "libs/widget" }\n',
      '[dependency-groups]\ndev = ["widget @ file:libs/widget"]\n',
    ]) {
      assert.equal(changing(source, "libs/widget/build.py"), true, source);
      assert.equal(changing(source, "libs/gadget/build.py"), false, source);
    }
    const unknown = '[dependency-groups]\ndev = ["widget @ file:${ROOT}/libs/widget"]\n';
    assert.equal(changing(unknown, "docs/a.md"), true, "a path with a variable");
    const pipfile = { Pipfile: '[packages]\nwidget = {path = "libs/widget"}\n' };
    const at = (text: string): Files => ({ ...pipfile, "libs/widget/build.py": text });
    assert.equal(asks(at("before\n"), at("after\n")), true);
  });
});

describe("tool settings: Pipfile and requirements files", () => {
  it("compares the sources of a Pipfile, not its packages", () => {
    const at = (url: string, packages: string): Files => ({
      Pipfile: `[[source]]\nurl = "${url}"\nname = "main"\n\n[packages]\n${packages}\n`,
    });
    const url = "https://r.invalid/simple";
    assert.equal(asks(at(url, 'gadget = "*"'), at(url, 'gadget = "==2.0"')), false);
    assert.equal(asks(at(url, ""), at("https://other.invalid/simple", "")), true);
    assert.equal(asks(at(url, ""), at(url, 'gadget = { git = "https://host.invalid/a" }')), true);
  });

  it("compares the options of a requirements file, and follows the files it reads", () => {
    for (const file of [
      "requirements.txt",
      "requirements-dev.in",
      "requirements/base.txt",
      "constraints.txt",
    ]) {
      const at = (text: string): Files => ({ [file]: text });
      const hashed = "gadget==2.0 \\\n    --hash=sha256:abc  # why\ngizmo>=1\n";
      assert.equal(asks(at("gadget==1.0\n"), at(hashed)), false, file);
      for (const line of [
        ...["--index-url https://r.invalid/simple", "-i https://r.invalid/simple", "-e ."],
        ...["--extra-index-url=https://r.invalid", "--find-links ./wheels", "-r other.txt"],
        ...["gadget @ https://host.invalid/a.whl", "./gadget", "gadget --config-settings=a=b"],
      ]) {
        assert.equal(asks(at("gadget==1.0\n"), at(`gadget==1.0\n${line}\n`)), true, line);
      }
    }
    const included = (text: string): Files => ({
      "requirements.txt": "-r deps/own.list\n",
      "deps/own.list": text,
    });
    assert.equal(asks(included("a==1\n"), included("a==2\n")), true);
  });
});
