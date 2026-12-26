import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const SRC = fileURLToPath(new URL("../../../src/", import.meta.url));
const CODE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const REASON = /^reason$|Reason$/u;

/** Whether a node is part of what `log.event(...)` gets. A reason there is told to the log only. */
function isLogged(node: ts.Node): boolean {
  for (let at = node.parent; !ts.isStatement(at) && !ts.isFunctionLike(at); at = at.parent) {
    if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) continue;
    if (at.expression.name.text === "event") return true;
  }
  return false;
}

/**
 * Every reason code that a literal in `src/` can become, with the files that
 * name it. Read from the syntax tree: what is given to a property, a
 * parameter or a type named `reason`, also through a constant or a condition.
 * The parts of a composed code are left out as `<file>: <template>`, and so
 * is what stands in the call of `log.event`.
 */
export function reasonCodesIn(directories: readonly string[]): {
  readonly codes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly composed: readonly string[];
} {
  const files = directories.flatMap((directory) =>
    readdirSync(join(SRC, directory), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(directory, name)),
  );
  const trees = files.map((file) => ({
    file: file.split(sep).join("/"),
    tree: ts.createSourceFile(file, readFileSync(join(SRC, file), "utf8"), 99, true),
  }));
  const constants = new Map<string, ts.Expression>();
  /** The positions of the parameters that take a reason, by function name. */
  const takes = new Map<string, Set<number>>();
  const each = (visit: (node: ts.Node, file: string) => void): void => {
    for (const { file, tree } of trees) {
      const walk = (node: ts.Node): void => {
        visit(node, file);
        ts.forEachChild(node, walk);
      };
      walk(tree);
    }
  };
  const isNamed = (name: ts.Node | undefined): name is ts.Identifier =>
    name !== undefined && ts.isIdentifier(name);
  each((node, file) => {
    if (ts.isVariableDeclaration(node) && isNamed(node.name) && node.initializer !== undefined) {
      const { text } = node.name;
      constants.set(`${file}:${text}`, node.initializer);
      if (/^[A-Z]/u.test(text)) constants.set(text, node.initializer);
    }
    if (!ts.isFunctionLike(node)) return;
    const owner = isNamed(node.name) ? node.name : node.parent;
    const name = isNamed(owner) ? owner : ts.isVariableDeclaration(owner) ? owner.name : undefined;
    if (!isNamed(name)) return;
    node.parameters.forEach((parameter, index) => {
      if (!isNamed(parameter.name) || !REASON.test(parameter.name.text)) return;
      for (const key of [name.text, `${file}:${name.text}`]) {
        takes.set(key, (takes.get(key) ?? new Set()).add(index));
      }
    });
  });
  const codes = new Map<string, Set<string>>();
  const composed = new Set<string>();
  const add = (node: ts.Node, file: string, depth = 0): void => {
    if (ts.isStringLiteralLike(node)) {
      if (CODE.test(node.text)) codes.set(node.text, (codes.get(node.text) ?? new Set()).add(file));
    } else if (ts.isTemplateExpression(node)) {
      const spans = node.templateSpans.map(({ literal }) => `*${literal.text}`);
      const text = `${node.head.text}${spans.join("")}`;
      if (/^[a-z*-]+$/u.test(text)) composed.add(`${file}: ${text}`);
    } else if (ts.isConditionalExpression(node)) {
      add(node.whenTrue, file, depth);
      add(node.whenFalse, file, depth);
    } else if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        add(node.left, file, depth);
        add(node.right, file, depth);
      }
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      add(node.expression, file, depth);
    } else if (ts.isUnionTypeNode(node)) {
      node.types.forEach((type) => {
        add(type, file, depth);
      });
    } else if (ts.isLiteralTypeNode(node)) {
      add(node.literal, file, depth);
    } else if (ts.isIdentifier(node) && depth < 3) {
      const value = constants.get(`${file}:${node.text}`) ?? constants.get(node.text);
      if (value !== undefined) add(value, file, depth + 1);
    }
  };
  each((node, file) => {
    if (ts.isObjectLiteralElement(node) && isLogged(node)) return;
    if (ts.isPropertyAssignment(node) && isNamed(node.name) && REASON.test(node.name.text)) {
      add(node.initializer, file);
    } else if (ts.isShorthandPropertyAssignment(node) && REASON.test(node.name.text)) {
      add(node.name, file);
    } else if (ts.isPropertySignature(node) && isNamed(node.name) && REASON.test(node.name.text)) {
      if (node.type !== undefined) add(node.type, file);
    } else if (ts.isTypeAliasDeclaration(node) && REASON.test(node.name.text)) {
      add(node.type, file);
    } else if (ts.isCallExpression(node)) {
      const called = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name
        : node.expression;
      if (!isNamed(called)) return;
      for (const index of takes.get(`${file}:${called.text}`) ?? takes.get(called.text) ?? []) {
        const given = node.arguments[index];
        if (given !== undefined) add(given, file);
      }
    }
  });
  return { codes, composed: [...composed].sort() };
}
