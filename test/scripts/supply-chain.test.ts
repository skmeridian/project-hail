import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MIN_RELEASE_AGE_MINUTES,
  checkAction,
  checkCommands,
  checkCompose,
  checkDockerfile,
  checkLockfile,
  checkNpmrc,
  checkPackageJson,
  checkPnpmSettings,
  checkRepository,
  checkWorkflow,
  isRelevant,
  stripYamlComment,
} from "../../scripts/supply-chain/index.mjs";
import type { Finding } from "../../scripts/supply-chain/index.mjs";

// Every fixture below is invented. The hex strings are filler, not real
// commits or image digests.
const SHA = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"ab".repeat(32)}`;
// The SSH user-at-host form of a git remote, assembled so that no literal in
// this file has the shape of an e-mail address.
const SSH_REMOTE = ["git", "example.invalid"].join("@");

const rules = (findings: readonly Finding[]): string[] => findings.map((found) => found.rule);
const lines = (...parts: string[]): string => parts.join("\n");

const goodWorkflow = lines(
  "name: Example",
  "on:",
  "  pull_request:",
  "  push:",
  "    branches: [main]",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  build:",
  "    permissions:",
  "      contents: read",
  "    runs-on: ubuntu-latest",
  "    services:",
  "      db:",
  `        image: postgres:17@${DIGEST}`,
  "    steps:",
  `      - uses: actions/checkout@${SHA} # v1.2.3`,
  "      - uses: ./.github/actions/local",
  "      - run: pnpm install --frozen-lockfile",
  "        env:",
  "          TOKEN: ${{ secrets.GITHUB_TOKEN }}",
);

describe("checkWorkflow", () => {
  const check = (text: string): Finding[] => checkWorkflow(".github/workflows/example.yml", text);

  it("accepts a compliant workflow, with LF or CRLF line endings", () => {
    assert.deepEqual(check(goodWorkflow), []);
    assert.deepEqual(check(goodWorkflow.replaceAll("\n", "\r\n")), []);
  });

  it("rejects an action pinned to a tag, a branch or a short SHA", () => {
    for (const ref of ["v4", "main", SHA.slice(0, 12)]) {
      const found = check(goodWorkflow.replace(`checkout@${SHA}`, `checkout@${ref}`));
      assert.deepEqual(rules(found), ["action-pin"], ref);
      assert.equal(found[0]?.line, 17);
    }
  });

  it("requires the version comment beside a pinned action", () => {
    assert.deepEqual(rules(check(goodWorkflow.replace(" # v1.2.3", ""))), [
      "action-version-comment",
    ]);
  });

  it("rejects a docker action, and says so when it has no digest either", () => {
    const tagged = goodWorkflow.replace("./.github/actions/local", "docker://alpine:3");
    assert.deepEqual(rules(check(tagged)), ["action-pin", "action-allow-list"]);
    const pinned = goodWorkflow.replace("./.github/actions/local", `docker://alpine:3@${DIGEST}`);
    assert.deepEqual(rules(check(pinned)), ["action-allow-list"]);
  });

  it("accepts only actions on the list, in workflows and in actions of this repository", () => {
    const uses = (name: string): string => `      - uses: ${name}@${SHA} # v1.2.3`;
    const found = (name: string): string[] => {
      const text = goodWorkflow.replace(/^.*actions\/checkout.*$/mu, uses(name));
      const action = lines("runs:", "  using: composite", "  steps:", uses(name));
      assert.deepEqual(
        rules(checkAction(".github/actions/local/action.yml", action)),
        rules(check(text)),
      );
      return rules(check(text));
    };
    for (const name of [
      "actions/cache/save",
      "github/codeql-action/init",
      "ossf/scorecard-action",
    ]) {
      assert.deepEqual(found(name), [], name);
    }
    for (const name of [
      "octo-org/checkout",
      "ossf/other",
      "actions-x/checkout",
      "x/actions/checkout",
    ]) {
      assert.deepEqual(found(name), ["action-allow-list"], name);
    }
  });

  it("sees an action however the line is written", () => {
    const name = `octo-org/checkout@${SHA}`;
    for (const step of [
      `      - "uses": ${name} # v1.2.3`,
      `      - { uses: "${name}" } # v1.2.3`,
      `      - { name: x, uses: ${name}, id: y } # v1.2.3`,
    ]) {
      const text = goodWorkflow.replace(/^.*actions\/checkout.*$/mu, step);
      assert.deepEqual(rules(check(text)), ["action-allow-list"], step);
    }
    const nextLine = lines("      - uses:", `          ${name} # v1.2.3`);
    const text = goodWorkflow.replace(/^.*actions\/checkout.*$/mu, nextLine);
    assert.deepEqual(rules(check(text)), ["action-pin", "action-allow-list"]);
  });

  it("rejects a workflow with no top-level permissions", () => {
    const text = goodWorkflow.replace("permissions:\n  contents: read\njobs:", "jobs:");
    assert.deepEqual(rules(check(text)), ["workflow-permissions"]);
  });

  it("rejects write scopes at the top level, in any spelling", () => {
    for (const block of [
      "permissions: write-all",
      "permissions:\n  contents: write",
      "permissions: { contents: write }",
    ]) {
      const text = goodWorkflow.replace("permissions:\n  contents: read\njobs:", `${block}\njobs:`);
      assert.deepEqual(rules(check(text)), ["workflow-permissions"], block);
    }
  });

  it("rejects a job without its own permissions and names the job", () => {
    const text = goodWorkflow.replace("    permissions:\n      contents: read\n", "");
    const found = check(text);
    assert.deepEqual(rules(found), ["job-permissions"]);
    assert.match(found[0]?.message ?? "", /job build /);
  });

  it("does not count a step-level key as job permissions", () => {
    const text = goodWorkflow
      .replace("    permissions:\n      contents: read\n", "")
      .replace("        env:", "        with:\n          permissions: read\n        env:");
    assert.deepEqual(rules(check(text)), ["job-permissions"]);
  });

  it("accepts an empty job permission block and rejects write-all", () => {
    const none = goodWorkflow.replace(
      "    permissions:\n      contents: read",
      "    permissions: {}",
    );
    assert.deepEqual(check(none), []);
    const all = goodWorkflow.replace(
      "    permissions:\n      contents: read",
      "    permissions: write-all",
    );
    assert.deepEqual(rules(check(all)), ["job-permissions"]);
  });

  it("rejects pull_request_target but ignores it in a comment", () => {
    const used = goodWorkflow.replace("  pull_request:", "  pull_request_target:");
    assert.deepEqual(rules(check(used)), ["pull-request-target"]);
    const commented = goodWorkflow.replace("  push:", "  push: # not pull_request_target");
    assert.deepEqual(check(commented), []);
  });

  it("rejects repository secrets in a pull-request-triggered workflow", () => {
    const named = goodWorkflow.replace("secrets.GITHUB_TOKEN", "secrets.DEPLOY_KEY");
    assert.deepEqual(rules(check(named)), ["pr-secrets"]);
    const inherited = `${goodWorkflow}\n    secrets: inherit`;
    assert.deepEqual(rules(check(inherited)), ["pr-secrets"]);
  });

  it("allows a named secret when no pull request can trigger the workflow", () => {
    const text = goodWorkflow
      .replace("  pull_request:\n", "")
      .replace("secrets.GITHUB_TOKEN", "secrets.DEPLOY_KEY");
    assert.deepEqual(check(text), []);
  });

  it("rejects a service image without a digest", () => {
    const text = goodWorkflow.replace(`postgres:17@${DIGEST}`, "postgres:17");
    assert.deepEqual(rules(check(text)), ["image-digest"]);
  });

  it("rejects an install that is not frozen", () => {
    const text = goodWorkflow.replace("pnpm install --frozen-lockfile", "pnpm install");
    assert.deepEqual(rules(check(text)), ["frozen-lockfile"]);
  });
});

describe("stripYamlComment", () => {
  it("keeps a # inside quotes or inside a token", () => {
    assert.equal(stripYamlComment('run: echo "a # b" # tail'), 'run: echo "a # b" ');
    assert.equal(stripYamlComment("ref: a#b"), "ref: a#b");
    assert.equal(stripYamlComment("# whole line"), "");
  });
});

describe("container images", () => {
  it("requires a digest on every compose image", () => {
    const text = lines("services:", "  db:", "    image: postgres:17", "  cache:");
    assert.deepEqual(rules(checkCompose("docker-compose.yml", text)), ["image-digest"]);
    assert.deepEqual(checkCompose("docker-compose.yml", `    image: "postgres:17@${DIGEST}"`), []);
  });

  it("exempts the tag of a locally built compose image, and nothing else", () => {
    const text = lines(
      "x-app: &app",
      "  image: widgets:local",
      "  build:",
      "    context: .",
      "services:",
      "  db:",
      "    image: postgres:17",
      "    environment:",
      "      build: unrelated",
      "  web:",
      "    build: .",
      "    image: widgets-web:local",
    );
    const found = checkCompose("deploy/compose.yml", text);
    assert.deepEqual(rules(found), ["image-digest"]);
    assert.equal(found[0]?.line, 7);
  });

  it("judges a FROM that names a build argument by the argument's default", () => {
    const pinned = lines(`ARG BASE=node:24@${DIGEST}`, "FROM ${BASE} AS build", "FROM $BASE");
    assert.deepEqual(checkDockerfile("Dockerfile", pinned), []);
    const tagged = lines("ARG BASE=node:24", "FROM ${BASE}");
    assert.deepEqual(rules(checkDockerfile("Dockerfile", tagged)), ["image-digest"]);
    const undeclared = lines("ARG BASE", "FROM ${BASE}");
    assert.deepEqual(rules(checkDockerfile("Dockerfile", undeclared)), ["image-digest"]);
  });

  it("requires a digest on external FROM and COPY --from images only", () => {
    const good = lines(
      `FROM --platform=linux/amd64 node:24@${DIGEST} AS build`,
      "FROM build AS test",
      "FROM scratch",
      "COPY --from=build /app /app",
      "COPY --from=0 /app /app",
    );
    assert.deepEqual(checkDockerfile("Dockerfile", good), []);
    const bad = lines("from node:24 as build", "FROM ${BASE}", "COPY --from=busybox:1 /bin /bin");
    const found = checkDockerfile("Dockerfile", bad.replaceAll("\n", "\r\n"));
    assert.deepEqual(rules(found), ["image-digest", "image-digest", "image-digest"]);
    assert.deepEqual(
      found.map((item) => item.line),
      [1, 2, 3],
    );
  });
});

describe("checkPackageJson", () => {
  const manifest = (extra: Record<string, unknown>): string =>
    JSON.stringify({ name: "widgets", packageManager: "pnpm@10.0.0", ...extra }, null, 2);
  const check = (extra: Record<string, unknown>): string[] =>
    rules(checkPackageJson("package.json", manifest(extra)));

  it("accepts the allow-listed runtime dependencies and registry dev dependencies", () => {
    const ok = {
      dependencies: { pg: "^8.0.0", yaml: "~2.1.0", zod: "4.0.0" },
      devDependencies: { "@octo/lint": "^1.0.0", prettier: ">=3 <4" },
    };
    assert.deepEqual(check(ok), []);
  });

  it("rejects a runtime dependency outside the allow-list, in any runtime section", () => {
    assert.deepEqual(check({ dependencies: { "left-pad": "^1.0.0" } }), ["runtime-allow-list"]);
    assert.deepEqual(check({ optionalDependencies: { fsevents: "^2.0.0" } }), [
      "runtime-allow-list",
    ]);
    assert.deepEqual(check({ peerDependencies: { react: "^19.0.0" } }), ["runtime-allow-list"]);
  });

  it("rejects git, URL, file, shorthand and alias sources", () => {
    for (const spec of [
      "git+https://example.invalid/octo-org/widgets.git",
      "github:octo-org/widgets",
      "octo-org/widgets",
      "https://example.invalid/widgets-1.0.0.tgz",
      "file:../widgets",
      "link:../widgets",
      "npm:other-widgets@1.0.0",
    ]) {
      assert.deepEqual(check({ devDependencies: { widgets: spec } }), ["registry-only"], spec);
    }
  });

  it("rejects bundled dependencies, a pnpm field and an unpinned package manager", () => {
    assert.deepEqual(check({ bundleDependencies: ["pg"] }), ["registry-only"]);
    assert.deepEqual(check({ pnpm: { onlyBuiltDependencies: ["widgets"] } }), ["pnpm-settings"]);
    assert.deepEqual(check({ packageManager: "pnpm@latest" }), ["package-manager"]);
    assert.deepEqual(check({ packageManager: "yarn@4.0.0" }), ["package-manager"]);
  });

  it("fails closed on a manifest it cannot parse", () => {
    assert.deepEqual(rules(checkPackageJson("package.json", "{ not json")), ["manifest"]);
  });

  it("reports the line of the offending entry", () => {
    const text = manifest({ dependencies: { pg: "^8.0.0", "left-pad": "^1.0.0" } });
    assert.equal(checkPackageJson("package.json", text)[0]?.line, 6);
  });
});

describe("checkLockfile", () => {
  const registry = lines(
    "packages:",
    "  '@octo/load-json-file@1.0.0':",
    "    resolution: {integrity: sha512-AAAAinvented==}",
    "  simple-git@3.0.0:",
    "    resolution: {integrity: sha512-BBBBinvented==}",
    "snapshots:",
    "  simple-git@3.0.0:",
    "    dependencies:",
    "      file: 1.0.0",
    "      load-json-file: 1.0.0(@octo/git@2.0.0)",
  );

  it("accepts registry packages, including names that look like protocols", () => {
    assert.deepEqual(checkLockfile("pnpm-lock.yaml", registry), []);
  });

  it("rejects git, tarball, URL and file resolutions", () => {
    for (const entry of [
      `    resolution: {commit: 0123abc, repo: ${SSH_REMOTE}:octo-org/widgets.git, type: git}`,
      "    resolution: {tarball: https://example.invalid/widgets-1.0.0.tgz}",
      "  widgets@https://example.invalid/widgets-1.0.0.tgz:",
      `  widgets@git+ssh://${SSH_REMOTE}/octo-org/widgets.git#0123abc:`,
      "        specifier: github:octo-org/widgets",
      "        version: file:../widgets",
      "        version: link:../widgets",
    ]) {
      const found = checkLockfile("pnpm-lock.yaml", `${registry}\n${entry}`);
      assert.deepEqual(rules(found), ["lockfile-source"], entry);
      assert.equal(found[0]?.line, 11);
    }
  });
});

describe("checkPnpmSettings", () => {
  const good = lines(
    `minimumReleaseAge: ${MIN_RELEASE_AGE_MINUTES} # one week`,
    "strictDepBuilds: true",
    "blockExoticSubdeps: true",
    "trustPolicy: no-downgrade",
    "allowBuilds:",
    "  widgets-native: false",
  );
  const check = (text: string): string[] => rules(checkPnpmSettings("pnpm-workspace.yaml", text));

  it("accepts the hardened settings", () => {
    assert.deepEqual(check(good), []);
  });

  it("rejects a missing, shortened or non-numeric cooldown", () => {
    assert.deepEqual(check(good.replace(/^minimumReleaseAge.*\n/, "")), ["pnpm-settings"]);
    assert.deepEqual(check(good.replace(String(MIN_RELEASE_AGE_MINUTES), "60")), ["pnpm-settings"]);
    assert.deepEqual(check(good.replace(String(MIN_RELEASE_AGE_MINUTES), "soon")), [
      "pnpm-settings",
    ]);
  });

  it("rejects loosened build, exotic-source and trust settings", () => {
    assert.deepEqual(check(good.replace("strictDepBuilds: true", "strictDepBuilds: false")), [
      "pnpm-settings",
    ]);
    assert.deepEqual(check(good.replace("blockExoticSubdeps: true\n", "")), ["pnpm-settings"]);
    assert.deepEqual(check(good.replace("no-downgrade", "off")), ["pnpm-settings"]);
    assert.deepEqual(check(`${good}\ndangerouslyAllowAllBuilds: true`), ["pnpm-settings"]);
    assert.deepEqual(check(`${good}\ntrustPolicyExclude:\n  - widgets`), ["pnpm-settings"]);
  });

  it("rejects a build script that is not on the allow-list", () => {
    assert.deepEqual(check(good.replace("widgets-native: false", "widgets-native: true")), [
      "build-scripts",
    ]);
    assert.deepEqual(check(`${good}\nonlyBuiltDependencies:\n  - widgets-native`), [
      "build-scripts",
    ]);
  });

  it("allows a cooldown exemption only for one exact version", () => {
    const exempt = (entry: string): string => `${good}\nminimumReleaseAgeExclude:\n  - ${entry}`;
    assert.deepEqual(check(exempt("widgets@1.2.4")), []);
    assert.deepEqual(check(exempt("'@octo/widgets@1.2.4'")), []);
    assert.deepEqual(check(exempt("widgets")), ["pnpm-settings"]);
    assert.deepEqual(check(exempt("'@octo/*'")), ["pnpm-settings"]);
  });
});

describe("checkNpmrc", () => {
  it("rejects a redirected registry, global or scoped", () => {
    assert.deepEqual(rules(checkNpmrc(".npmrc", "registry=https://example.invalid/")), [
      "registry-only",
    ]);
    assert.deepEqual(rules(checkNpmrc(".npmrc", "@octo:registry = https://example.invalid/")), [
      "registry-only",
    ]);
    assert.deepEqual(
      checkNpmrc(".npmrc", "registry=https://registry.npmjs.org/\nsave-exact=true"),
      [],
    );
  });
});

describe("checkCommands", () => {
  const script = (text: string): string[] => rules(checkCommands("scripts/setup.sh", text));
  const doc = (text: string): string[] => rules(checkCommands("docs/guide.md", text));

  it("rejects package runners without an exact version", () => {
    for (const command of [
      "npx widgets-cli build",
      "npx -y widgets-cli@latest",
      "npx widgets-cli@^1.2.0",
      "pnpm dlx widgets-cli",
      "pnpx widgets-cli",
      "yarn dlx @octo/widgets-cli",
      "bunx widgets-cli",
      "npm exec widgets-cli",
      "npx --package widgets-cli widgets",
      "FOO=1 npx widgets-cli",
    ]) {
      assert.deepEqual(script(command), ["unpinned-tool"], command);
    }
  });

  it("accepts an exact version and a run that cannot download", () => {
    for (const command of [
      "npx widgets-cli@1.2.3 build",
      "pnpm dlx @octo/widgets-cli@1.2.3",
      "npx --yes --package=widgets-cli@1.2.3 widgets",
      "npx --no-install widgets-cli",
      "pnpm exec widgets-cli",
    ]) {
      assert.deepEqual(script(command), [], command);
    }
  });

  it("rejects a remote script piped into an interpreter", () => {
    for (const command of [
      "curl -fsSL https://example.invalid/install.sh | sh",
      "curl https://example.invalid/install.sh | sudo bash -s --",
      "wget -qO- https://example.invalid/install.sh | /bin/bash",
      "bash <(curl -fsSL https://example.invalid/install.sh)",
      'sh -c "$(curl -fsSL https://example.invalid/install.sh)"',
      "irm https://example.invalid/install.ps1 | iex",
    ]) {
      assert.deepEqual(script(command), ["unpinned-tool"], command);
    }
  });

  it("accepts a download that is saved rather than run", () => {
    assert.deepEqual(script("curl -fsSLo tool.tgz https://example.invalid/tool-1.2.3.tgz"), []);
    assert.deepEqual(script("curl -s https://example.invalid/status | grep ok"), []);
  });

  it("reads Markdown only inside code, so prose can name the commands", () => {
    assert.deepEqual(doc("Never use npx or pnpm dlx for tools, and never `curl | sh`."), []);
    assert.deepEqual(doc("The rule covers `npx`, `pnpm dlx` and `bunx`."), []);
    assert.deepEqual(doc("Run `npx widgets-cli` to start."), ["unpinned-tool"]);
    const fenced = lines(
      "Install:",
      "",
      "```sh",
      "pnpm dlx widgets-cli",
      "```",
      "",
      "npx is banned",
    );
    const found = checkCommands("README.md", fenced);
    assert.deepEqual(rules(found), ["unpinned-tool"]);
    assert.equal(found[0]?.line, 4);
  });
});

describe("checkRepository", () => {
  const base = [
    { path: "package.json", text: JSON.stringify({ packageManager: "pnpm@10.0.0" }) },
    { path: "pnpm-lock.yaml", text: "lockfileVersion: '9.0'" },
    {
      path: "pnpm-workspace.yaml",
      text: lines(
        `minimumReleaseAge: ${MIN_RELEASE_AGE_MINUTES}`,
        "strictDepBuilds: true",
        "blockExoticSubdeps: true",
        "trustPolicy: no-downgrade",
      ),
    },
  ];

  it("passes a minimal compliant repository", () => {
    assert.deepEqual(checkRepository(base), []);
  });

  it("fails closed when a required file is missing", () => {
    assert.deepEqual(rules(checkRepository(base.slice(0, 1))), ["missing-file", "missing-file"]);
  });

  it("routes each file to its checks by path", () => {
    const found = checkRepository([
      ...base,
      { path: ".github/workflows/release.yaml", text: "on: push\njobs: {}" },
      { path: "docker/worker.Dockerfile", text: "FROM node:24" },
      { path: "deploy/compose.prod.yml", text: "    image: postgres:17" },
      { path: "package-lock.json", text: "{}" },
      { path: "docs/setup.md", text: "`npx widgets-cli`" },
    ]);
    assert.deepEqual(
      found.map((item) => `${item.file}:${item.rule}`),
      [
        ".github/workflows/release.yaml:workflow-permissions",
        "docker/worker.Dockerfile:image-digest",
        "deploy/compose.prod.yml:image-digest",
        "package-lock.json:lockfile-source",
        "docs/setup.md:unpinned-tool",
      ],
    );
  });

  it("selects the files worth reading and skips test fixtures", () => {
    for (const path of ["Dockerfile", "README.md", "scripts/run.mjs", "pnpm-lock.yaml", ".npmrc"]) {
      assert.equal(isRelevant(path), true, path);
    }
    for (const path of ["test/scripts/supply-chain.test.ts", "LICENSE", "docs/diagram.png"]) {
      assert.equal(isRelevant(path), false, path);
    }
  });
});
