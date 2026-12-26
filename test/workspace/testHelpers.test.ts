import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { pathMatcher } from "../../src/workspace/glob.js";
import type { HelperScanLimits } from "../../src/workspace/testHelpers.js";
import { findTestHelpers, HELPER_SCAN_LIMITS } from "../../src/workspace/testHelpers.js";
import { DEFAULT_TEST_PATHS } from "../../src/util/testPaths.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot } from "./support/harness.js";

const isTest = pathMatcher(DEFAULT_TEST_PATHS);
const STUB = "src/lib/stub.ts";
const RELATIVE = 'import { stub } from "../src/lib/stub.js";\n';

describe("findTestHelpers", () => {
  let root: TempRoot;
  let origin: Origin;
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit("main", { "README.md": "seed\n" }, "seed");
  });
  after(() => root.dispose());

  /** What is found for a change to `changed` in a real repository that holds the files. */
  const find = async (
    files: Record<string, string>,
    changed: readonly string[] = [STUB],
    limits: HelperScanLimits = HELPER_SCAN_LIMITS,
  ): Promise<string[]> => {
    const branch = `case-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const all = { [STUB]: "export const stub = 1;\n", ...files };
    const sha = await origin.commit(branch, all, "case");
    const at = { cwd: origin.url };
    const found = await findTestHelpers(root.git, at, sha, changed, isTest, limits);
    return found.map(({ path, basis, importedBy }) => `${basis} ${path} < ${importedBy ?? "-"}`);
  };
  const ONLY = [`only-tests ${STUB} < test/a.test.ts`];

  it("flags a helper that only an unchanged test imports, and nothing that no test imports", async () => {
    assert.deepEqual(await find({ "test/a.test.ts": RELATIVE }), ONLY);
    assert.deepEqual(await find({ "test/a.test.ts": 'import "../src/other.js";\n' }), []);
  });

  it("clears a file only for a real import by a file that is no test", async () => {
    const test = { "test/a.test.ts": RELATIVE };
    const mentions = {
      "src/words.ts": [
        'export const words = ["stub", "./stub", "lib/stub"];',
        '// import { stub } from "./lib/stub.js";',
        "export const text = `",
        'import { stub } from "./lib/stub.js";',
        "`;",
      ].join("\n"),
      "src/view.tsx": 'export const view = <p>it\'s a "stub"</p>;\n',
      "docs/stub.txt": 'import "../src/lib/stub.js"\n',
      "src/other/stub.ts": "export {};\n",
      "src/other/main.ts": 'import "./stub.js";\n',
    };
    assert.deepEqual(await find({ ...test, ...mentions }), ONLY);
    for (const [file, text] of Object.entries({
      "src/main.ts": 'import {\n  stub,\n} from "./lib/stub.js";\n',
      "src/index.ts": 'export * from "./lib/stub";\r\n',
      "src/load.cjs": 'const { stub } = require("./lib/stub");\n',
      "src/lazy.ts": 'export const load = () => import("./lib/stub.js");\n',
      "src/odd.ts": 'const r = /["`]/u;\nimport "./lib/stub.js";\n',
      "src/App.vue": "<script>\nimport { stub } from './lib/stub';\n</script>\n<p>it's</p>\n",
      "index.html": '<script type="module" src="/src/lib/stub.ts"></script>\n',
    })) {
      assert.deepEqual(await find({ ...test, [file]: text }), [], file);
    }
  });

  it("resolves the aliases of the compiler settings, also when a file extends another", async () => {
    const paths =
      '{ // aliases\n "compilerOptions": { "paths": { "#lib/*": ["./src/lib/*"], }, } }';
    const viaPaths = { "test/a.test.ts": 'import "#lib/stub";\n', "tsconfig.json": paths };
    assert.deepEqual(await find(viaPaths), ONLY);
    assert.deepEqual(await find({ ...viaPaths, "src/main.ts": 'import "#lib/stub";\n' }), []);
    const baseUrl = '{ "compilerOptions": { "baseUrl": "src" } }';
    const viaBase = { "test/a.test.ts": 'import "lib/stub";\n', "tsconfig.json": baseUrl };
    assert.deepEqual(await find(viaBase), ONLY);
    const extended = {
      "test/a.test.ts": 'import "lib/stub";\n',
      "tsconfig.json": '{ "extends": "./tsconfig.base" }',
      "tsconfig.base.json": baseUrl,
    };
    assert.deepEqual(await find(extended), ONLY);
    // The usual `@/` needs no setting.
    const usual = { "test/a.test.ts": RELATIVE, "src/main.js": 'import "@/lib/stub";\n' };
    assert.deepEqual(await find(usual), []);
  });

  it("clears an entry point of a package, and what another package imports by name", async () => {
    const test = { "test/a.test.ts": RELATIVE };
    for (const manifest of [
      '{ "exports": { "./stub": { "types": "./dist/lib/stub.d.ts" } } }',
      '{ "bin": { "stub": "src/lib/stub.ts" } }',
      '{ "scripts": { "start": "node src/lib/stub.ts" } }',
    ]) {
      assert.deepEqual(await find({ ...test, "package.json": manifest }), [], manifest);
    }
    const whole = '{ "exports": { "./*": "./dist/*.js" } }';
    assert.deepEqual(await find({ ...test, "package.json": whole }), ONLY);

    const file = "packages/core/src/index.ts";
    const packages = {
      [file]: "export {};\n",
      "packages/core/package.json": '{ "name": "@octo-org/core" }',
      "packages/core/test/a.test.ts": 'import "../src/index.js";\n',
    };
    const flagged = [`only-tests ${file} < packages/core/test/a.test.ts`];
    assert.deepEqual(await find(packages, [file]), flagged);
    const used = { ...packages, "packages/app/main.ts": 'import "@octo-org/core";\n' };
    assert.deepEqual(await find(used, [file]), []);
  });

  it("takes a file a test is named after for its subject, in a file-based router", async () => {
    const handler = "export async function GET() {\n  return Response.json(await load());\n}\n";
    const files = {
      "app/users/route.ts": handler,
      "app/users/route.test.ts": 'import { GET } from "./route.js";\n',
      "app/teams/route.ts": handler,
      "app/teams/__tests__/route.test.ts": 'import { GET } from "../route.js";\n',
      "app/posts/[id]/page.tsx": "export default function Page() {\n  return <Post />;\n}\n",
      "test/posts/[id]/page.test.tsx": 'import Page from "../../../app/posts/[id]/page.js";\n',
      // No test is named after these two.
      "app/jobs/route.ts": handler,
      "app/route.ts": handler,
      "test/route.test.ts": 'import "../app/jobs/route.js";\nimport "../app/route.js";\n',
    };
    const routes = Object.keys(files).filter((file) => /(?:route|page)\.tsx?$/u.test(file));
    assert.deepEqual(await find(files, routes), [
      "only-tests app/jobs/route.ts < test/route.test.ts",
      "only-tests app/route.ts < test/route.test.ts",
    ]);
  });

  it("knows a mirrored test tree, and still asks about a real helper in it", async () => {
    const code = "export const run = (x) => work(x);\n";
    const files = {
      "src/a/b.ts": code,
      "test/a/b.test.ts": 'import "../../src/a/b.js";\nimport "../../src/testing/server.js";\n',
      "src/a/c.ts": code,
      "test/a/c.spec.ts": 'import "../../src/a/c.js";\nimport "../../src/testing/server.js";\n',
      "src/testing/server.ts": code,
      "src/a/rates.ts": "export const rates = { low: 1, high: compute(2) };\n",
      "test/a/rates.test.ts": 'import "../../src/a/rates.js";\n',
      "src/a/expected.ts": "export function expected() {\n  return { total: 5 };\n}\n",
      "test/a/expected.test.ts": 'import "../../src/a/expected.js";\n',
    };
    const changed = Object.keys(files).filter((file) => file.startsWith("src/"));
    assert.deepEqual((await find(files, changed)).sort(), [
      "only-tests src/a/expected.ts < test/a/expected.test.ts",
      "only-tests src/a/rates.ts < test/a/rates.test.ts",
      "only-tests src/testing/server.ts < test/a/b.test.ts",
    ]);
  });

  it("asks about a shared helper that has a test of its own", async () => {
    const code = "export const start = (x) => work(x);\n";
    const both = 'import "../src/testing/fakeClock.js";\nimport "../src/testing/matchers.js";\n';
    const files: Record<string, string> = {
      "src/testing/fakeClock.ts": code,
      "src/testing/fakeClock.test.ts": 'import "./fakeClock.js";\n',
      "src/testing/matchers.ts": code,
      "test/testing/matchers.test.ts": 'import "../../src/testing/matchers.js";\n',
    };
    const changed = ["src/testing/fakeClock.ts", "src/testing/matchers.ts"];
    assert.deepEqual(await find(files, changed), [], "only their own tests import them");
    assert.deepEqual(await find({ ...files, "test/orders.test.ts": both }, changed), [
      "only-tests src/testing/fakeClock.ts < test/orders.test.ts",
      "only-tests src/testing/matchers.ts < test/orders.test.ts",
    ]);
    // An import of another test that may mean the file is enough to ask.
    const computed = "await import(`../src/testing/${name}.js`);\n";
    assert.deepEqual(await find({ ...files, "test/orders.test.ts": computed }, changed), [
      "unclear src/testing/fakeClock.ts < test/orders.test.ts",
      "unclear src/testing/matchers.ts < test/orders.test.ts",
    ]);
    // Two tests of one subject, both named after it, are its own.
    const twice = {
      "test/testing/fakeClock.spec.ts": 'import "../../src/testing/fakeClock.js";\n',
    };
    assert.deepEqual(await find({ ...files, ...twice }, changed), []);
    // Product code that uses it makes it product code, whoever else imports it.
    const used = {
      "test/orders.test.ts": both,
      "src/main.ts": `import "./testing/fakeClock.js";\n`,
    };
    assert.deepEqual(await find({ ...files, ...used }, changed), [
      "only-tests src/testing/matchers.ts < test/orders.test.ts",
    ]);
  });

  it("tells helpers with working code from files that may hold what a test expects", async () => {
    const helper = "export const start = () => listen(0);\n";
    const files: Record<string, string> = {
      "src/testing/server.ts": helper,
      "src/testing/table.ts": "export const table = { a: 1 };\n",
      "src/testing/total.ts": "export const total = () => ({ sum: 5 });\n",
      "src/testing/both.ts": "const hidden = () => work();\nexport const both = [hidden];\n",
      "src/testing/broken.ts": "export const a = () => work(`never closed);\n",
      "src/testing/expected/users.ts": helper,
      "src/testing/users.json": "{}\n",
      "src/testing/users.snapshot.ts": helper,
    };
    const changed = Object.keys(files);
    files["test/a.test.ts"] = changed.map((file) => `import "../${file}";\n`).join("");
    const branch = "data";
    await origin.branch(branch, "main");
    const sha = await origin.commit(branch, files, "data");
    const at = { cwd: origin.url };
    const found = await findTestHelpers(root.git, at, sha, changed, isTest);
    assert.deepEqual(found.map(({ path }) => path).sort(), [...changed].sort());
    const open = (list: typeof found) => list.filter(({ data }) => !data).map(({ path }) => path);
    assert.deepEqual(open(found), ["src/testing/server.ts"]);
    // Not looked at is not known to be code.
    const none = { ...HELPER_SCAN_LIMITS, maxFiles: 0 };
    assert.deepEqual(open(await findTestHelpers(root.git, at, sha, changed, isTest, none)), []);
  });

  it("is not misled by an index file that only tests import", async () => {
    const helper = "src/testing/clock.ts";
    const index = "src/testing/index.ts";
    const files: Record<string, string> = {
      [helper]: "export const start = (x) => work(x);\n",
      "src/testing/all.ts": 'export * from "./clock.js";\n',
      [index]: 'export * from "./all.js";\n',
      "test/a.test.ts": 'import { start } from "../src/testing";\n',
    };
    const held = [`only-tests ${helper} < src/testing/all.ts`];
    assert.deepEqual(await find(files, [helper]), held);
    assert.deepEqual(await find(files, [index]), [`only-tests ${index} < test/a.test.ts`]);
    // Through an alias that does not name the folder.
    const alias = '{ "compilerOptions": { "paths": { "@kit": ["./src/testing/index.ts"] } } }';
    const aliased = { "tsconfig.json": alias, "test/a.test.ts": 'import "@kit";\n' };
    assert.deepEqual(await find({ ...files, ...aliased }, [helper]), held);
    // A test of its own does not help, product code further up does.
    const own = { "src/testing/clock.test.ts": 'import "./clock.js";\n' };
    assert.deepEqual(await find({ ...files, ...own }, [helper]), held);
    const used = {
      "src/app.ts": 'import "./testing/index.js";\n',
      "src/main.ts": 'import "./app.js";\n',
    };
    assert.deepEqual(await find({ ...files, ...used }, [helper]), []);
    // Files that import each other and nothing else are no product code.
    const loop = { [helper]: 'export * from "./index.js";\n' };
    assert.deepEqual(await find({ ...files, ...loop }, [helper]), held);
  });

  it("knows a private package that is a kit for tests from one that code uses", async () => {
    const entry = "packages/kit/src/index.ts";
    const files = {
      [entry]: "export const start = (x) => work(x);\n",
      "packages/kit/package.json":
        '{ "name": "@octo-org/kit", "private": true, "main": "dist/index.js" }',
      "packages/app/test/a.test.ts": 'import "@octo-org/kit";\n',
    };
    assert.deepEqual(await find(files, [entry]), [
      `only-tests ${entry} < packages/app/test/a.test.ts`,
    ]);
    const used = { "packages/app/src/main.ts": 'import "@octo-org/kit";\n' };
    assert.deepEqual(await find({ ...files, ...used }, [entry]), []);
  });

  it("follows a long chain up to the entry", async () => {
    const files: Record<string, string> = { "test/a.test.ts": 'import "../src/s0.js";\n' };
    for (let i = 0; i < 30; i += 1) files[`src/s${String(i)}.ts`] = "export {};\n";
    for (let i = 0; i < 29; i += 1) {
      files[`src/s${String(i + 1)}.ts`] = `import "./s${String(i)}.js";\n`;
    }
    assert.deepEqual(await find(files, ["src/s0.ts"]), []);
  });

  it("asks about an import it cannot resolve only when a changed file may be its target", async () => {
    const unclear = [`unclear ${STUB} < test/a.test.ts`];
    const manifest = { "package.json": '{ "devDependencies": { "stub-kit": "1.0.0" } }' };
    for (const text of [
      'import "@app/lib/stub";\n',
      "const name = 'x';\nawait import(`../src/lib/${name}.js`);\n",
      'require(path.join(__dirname, "../src/lib", name));\n',
      'const file = "../src/lib/stub.js";\nawait import(file);\n',
    ]) {
      assert.deepEqual(await find({ ...manifest, "test/a.test.ts": text }), unclear, text);
    }
    for (const text of [
      'import "@app/lib/other";\nimport "react";\nimport "node:fs";\n',
      'import "stub-kit/stub";\n',
      "await import(name);\nrequire(`${dir}/${name}.js`);\n",
      "await import(`../src/routes/${name}.js`);\n",
    ]) {
      assert.deepEqual(await find({ ...manifest, "test/a.test.ts": text }), [], text);
    }
    // Product code that may load the file does not clear it, and is named.
    const product = "export const load = (name) => import(`./lib/${name}.js`);\n";
    assert.deepEqual(await find({ "test/a.test.ts": RELATIVE, "src/main.js": product }), [
      `unclear ${STUB} < src/main.js`,
    ]);
  });

  it("clears nothing it had no time or room to look at, and still clears what is quick to see", async () => {
    const files: Record<string, string> = { "test/a.test.ts": RELATIVE };
    for (let i = 0; i < 20; i += 1) files[`src/many/m${String(i)}.ts`] = "export {};\n";
    const limit = [`limit ${STUB} < -`];
    assert.deepEqual(await find(files), ONLY);
    for (const low of [{ maxFiles: 5 }, { maxBytes: 100 }, { maxMs: 0 }]) {
      const limits = { ...HELPER_SCAN_LIMITS, ...low };
      assert.deepEqual(await find(files, [STUB], limits), limit, JSON.stringify(low));
    }
    const nested = { "test/a.test.ts": RELATIVE, "test/b.test.ts": "`${".repeat(1_000) };
    assert.deepEqual(await find(nested), limit);
    const few = { ...HELPER_SCAN_LIMITS, maxFiles: 5 };
    const used = { ...files, "src/main.ts": 'import "./lib/stub.js";\n' };
    assert.deepEqual(await find(used, [STUB], few), []);
    // A change to files no test can import costs nothing.
    const none = { ...HELPER_SCAN_LIMITS, maxMs: 0 };
    assert.deepEqual(await find(files, ["README.md", "src/a.py", "package.json"], none), []);
  });
});
