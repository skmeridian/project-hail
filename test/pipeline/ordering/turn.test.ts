import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import type { ChangedFile } from "../../../src/forge/types.js";
import { decideStop } from "../../../src/pipeline/gate/evaluate.js";
import {
  ENDS_BY_ITSELF,
  endsUpdates,
  holds,
  lineMove,
  NEEDS_SOMEBODY,
  occupiedPaths,
  overlaps,
} from "../../../src/pipeline/ordering/turn.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { Blocker } from "../../../src/pipeline/types.js";

const none = () => false;
const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  ...{ path, status: "modified", additions: 1, deletions: 0 },
  ...over,
});

it("counts both names of a renamed file, and does not guess an unreadable list", () => {
  const files = [file("new.ts", { status: "renamed", previousPath: "old.ts" }), file("a.ts")];
  assert.deepEqual(occupiedPaths(readable(files)), ["new.ts", "old.ts", "a.ts"]);
  assert.equal(occupiedPaths(unreadable("unreadable", "error")), null);
  const many = Array.from({ length: 3_001 }, (_, n) => file(`${String(n)}.ts`));
  assert.equal(occupiedPaths(readable(many)), null);
});

it("finds a shared file that counts, and takes unknown files for shared", () => {
  assert.equal(overlaps(["a", "b"], ["b"], none), true);
  assert.equal(overlaps(["a"], ["b"], none), false);
  const ignored = overlaps(["b"], ["b"], (path) => path === "b");
  assert.equal(ignored, false);
  assert.equal(overlaps(null, ["b"], none), true);
  assert.equal(overlaps(["b"], null, none), true);
});

it("lets one hold others for the longest wait, and twice that while it waits itself", () => {
  const entry = { threadKey: "octo-org/widgets#1", paths: null, head: "aaa", turn: "1" };
  const order = { order: "overlap", maxWaitMs: 10, ignores: none } as const;
  const at = (heldForMs: number, waits: boolean) => holds({ ...entry, heldForMs, waits }, order);
  assert.deepEqual(
    [at(9, false), at(10, false), at(19, true), at(20, true)],
    [true, false, true, false],
  );
});

const move = (stop: Blocker["stop"], reason: string, routeTo?: Blocker["routeTo"]) => {
  const route = routeTo === undefined ? {} : { routeTo };
  const blocker: Blocker = { predicate: "x", reason, message: "invented", stop, ...route };
  return lineMove(decideStop({ kind: "blocked", blockers: [blocker] }));
};

it("joins to merge or to be updated, and leaves for a fix or a refusal", () => {
  assert.equal(lineMove({ kind: "merge", head: "aaa" }), "turn");
  assert.equal(move("route", "behind-base", "run.update-branch"), "turn");
  assert.equal(move("route", "conflict", "run.resolve-conflict"), "turn");
  assert.equal(move("route", "review-missing", "run.internal-review"), "keep");
  assert.equal(move("route", "external-missing", "run.external-review"), "keep");
  assert.equal(move("route", "checks-red", "run.fixer"), "leave");
  assert.equal(move("refuse", "checks-red"), "leave");
  assert.equal(move("refuse", "hold"), "leave");
  assert.equal(move("refuse", "changes-requested"), "leave");
  assert.equal(move("skip", "no-consent"), "leave");
});

it("leaves when one of several reasons needs a person, whichever the gate acts on", () => {
  const by = (reason: string, stop: Blocker["stop"], routeTo?: Blocker["routeTo"]): Blocker => ({
    ...{ predicate: "x", reason, message: "invented", stop },
    ...(routeTo === undefined ? {} : { routeTo }),
  });
  const all = (...blockers: Blocker[]) => lineMove(decideStop({ kind: "blocked", blockers }));
  const pending = by("checks-pending", "park");
  const approval = by("approvals-missing", "park");
  const behind = by("behind-base", "route", "run.update-branch");
  const review = by("review-missing", "route", "run.internal-review");
  assert.equal(all(pending, approval), "leave");
  assert.equal(all(review, approval), "leave");
  assert.equal(all(behind, approval), "leave");
  assert.equal(all(pending, by("threads-open", "refuse")), "leave");
  assert.equal(all(pending, by("findings-open", "route", "run.fixer")), "leave");
  assert.equal(all(review, pending, by("external-pending", "park"), behind), "keep");
  assert.equal(all(behind, by("mergeability-unknown", "wait")), "turn");
});

it("leaves when no machine is expected to end the stop this time", () => {
  const usual = { predicate: "x", reason: "checks-pending", message: "invented" } as const;
  const stops: readonly Blocker[] = [
    { ...usual, stop: "park" },
    { ...usual, stop: "route", routeTo: "run.external-review" },
  ];
  for (const blocker of stops) {
    const moveOf = (one: Blocker) => lineMove(decideStop({ kind: "blocked", blockers: [one] }));
    assert.equal(moveOf(blocker), "keep");
    assert.equal(moveOf({ ...blocker, holdsNobody: true }), "leave");
  }
});

it("knows the notices after which no update of the branch goes on", () => {
  assert.equal(endsUpdates("gate-blocked", "run.update-branch"), true);
  assert.equal(endsUpdates("job-failed", "run.resolve-conflict"), true);
  assert.equal(endsUpdates("limit-parked", null), true);
  assert.equal(endsUpdates("gate-blocked", null), false, "a missing approval, for example");
  assert.equal(endsUpdates("job-failed", "run.fixer"), false);
});

const QUIET = ["wait", "retry", "park"];
const SRC = fileURLToPath(new URL("../../../src/", import.meta.url));

/** The reason of every `wait`, `retry` and `park` that the gate, the policy and the scans build, from the syntax tree. */
function quietReasons(): ReadonlySet<string> {
  const files = ["pipeline/gate", "policy", "security"].flatMap((directory) =>
    readdirSync(join(SRC, directory), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(SRC, directory, name)),
  );
  const found = new Set<string>();
  const quiet = (node: ts.Node | undefined) =>
    node !== undefined && ts.isStringLiteral(node) && QUIET.includes(node.text);
  const add = (node: ts.Node | undefined) => {
    if (node === undefined) return;
    if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(add);
    else found.add(ts.isStringLiteral(node) ? node.text : node.getText());
  };
  const walk = (node: ts.Node): void => {
    // `block(..., reason, message, stop)`
    if (ts.isCallExpression(node) && node.arguments.length > 2 && quiet(node.arguments.at(-1))) {
      add(node.arguments.at(-3));
    }
    if (ts.isObjectLiteralExpression(node)) {
      const value = (name: string) =>
        node.properties
          .filter(ts.isPropertyAssignment)
          .find((property) => property.name.getText() === name)?.initializer;
      if (quiet(value("stop"))) add(value("reason") ?? node);
    }
    ts.forEachChild(node, walk);
  };
  for (const file of files) {
    walk(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
  }
  return found;
}

/** What stands in the source in place of a literal, with the reasons it becomes. */
const SCANS = ["secrets-clean", "vulns-within-policy"];
const COMPOSED: Readonly<Record<string, readonly string[]>> = {
  PUSH_UNKNOWN: ["push-permission-unknown"],
  BASE_STACKED: ["base-stacked"],
  "`${id}-stale`": SCANS.map((id) => `${id}-stale`),
  "`${id}${SCAN_PENDING}`": SCANS.map((id) => `${id}-pending`),
  "`${id}${SCAN_UNREADABLE}`": SCANS.map((id) => `${id}-unreadable`),
  '{ predicate: RISKY_CHANGE_PREDICATE_ID, stop: "wait", ...open }': ["ci-scripts-pending"],
  // A rule of the repository: it cannot be read, or it waits for an approval.
  "`${id}-unreadable`": ["rule-linked-issue-unreadable"],
  id: ["rule-linked-issue"],
  // What has to happen before a rule can be judged.
  "first.before.reason": ["visual-check-pending", "visual-check-failed", "visual-check-empty"],
};

it("knows for every reason that waits whether a machine ends it or somebody has to", () => {
  const written = [...quietReasons()].flatMap((text) => COMPOSED[text] ?? [text]);
  assert.ok(written.length > 15, "the syntax tree gave the reasons");
  const machine = [...ENDS_BY_ITSELF];
  const sorted = (reason: string) =>
    ENDS_BY_ITSELF.has(reason) !== NEEDS_SOMEBODY.has(reason) || reason.startsWith("rule-");
  assert.deepEqual(
    written.filter((reason) => !sorted(reason)),
    [],
    "put each into ENDS_BY_ITSELF or NEEDS_SOMEBODY in src/pipeline/ordering/turn.ts",
  );
  assert.deepEqual(
    [...machine, ...NEEDS_SOMEBODY].filter((reason) => !written.includes(reason)),
    [],
    "no gate says these any more",
  );
  for (const stop of ["wait", "retry", "park"] as const) {
    for (const reason of machine) assert.equal(move(stop, reason), "keep", reason);
    for (const reason of NEEDS_SOMEBODY) assert.equal(move(stop, reason), "leave", reason);
    assert.equal(move(stop, "rule-linked-issue-unreadable"), "leave", "a lasting cause");
    assert.equal(move(stop, "rule-linked-issue"), "leave", "it waits for an approval");
    assert.equal(move(stop, "never-seen"), "leave", "an unknown one holds nobody back");
  }
});
