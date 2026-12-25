import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { exportsCode } from "../../src/workspace/imports.js";
import { isNamedAfter } from "../../src/workspace/testSubject.js";

describe("isNamedAfter", () => {
  it("matches the name beside the file, in __tests__ beside it, or at the mirrored path", () => {
    for (const [test, file] of [
      ["app/users/route.test.ts", "app/users/route.ts"],
      ["app/users/__tests__/route.ts", "app/users/route.ts"],
      ["test/a/b.test.ts", "src/a/b.ts"],
      ["test/src/a/b.spec.js", "src/a/b.ts"],
      ["packages/x/tests/b_test.ts", "packages/x/src/b.ts"],
      ["test/users/index.test.ts", "src/users/index.ts"],
    ] as const) {
      assert.ok(isNamedAfter(test, file), `${test} ${file}`);
    }
  });

  it("does not match another folder, a generic name alone, or a file that is no marked test", () => {
    for (const [test, file] of [
      ["test/b.test.ts", "src/a/b.ts"],
      ["test/teams/route.test.ts", "app/users/route.ts"],
      ["test/index.test.ts", "src/index.ts"],
      ["packages/y/test/b.test.ts", "packages/x/src/b.ts"],
      ["test/a/b.ts", "src/a/b.ts"],
      ["test/support/clock.test.ts", "test/support/clock.ts"],
      ["test/a/b.test.ts", "src/a/bb.ts"],
    ] as const) {
      assert.ok(!isNamedAfter(test, file), `${test} ${file}`);
    }
  });
});

describe("exportsCode", () => {
  it("wants an exported function or class that does something", () => {
    for (const text of [
      "export function a(x: number) {\n  return b(x);\n}",
      "export default async function Page() {\n  return <Post />;\n}",
      "export const GET = async (request: Request) => handle(request);",
      "export class A {\n  run() {\n    return 1;\n  }\n}",
      "module.exports = function () {\n  work();\n};",
      "exports.run = () => work();",
    ]) {
      assert.ok(exportsCode(text), text);
    }
    for (const text of [
      'export const expected = { a: "f()", b: [1, 2] };',
      "export const table = new Map([[1, 2]]);\nexport default Object.freeze({ a: 1 });",
      "export const expected = () => ({ a: 1 });",
      "function hidden() {\n  work();\n}\nexport const a = 1;",
      "// export function a() { b(); }\nexport {};",
      "module.exports = { a: 1 };",
      "export const a = `never closed",
    ]) {
      assert.ok(!exportsCode(text), text);
    }
  });
});
