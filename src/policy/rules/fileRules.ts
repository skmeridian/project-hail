/** Rules over the files a pull request changes. Paths are compared as the code host reports them. */
import type { ChangedFile } from "../../forge/types.js";
import { changedPaths, matchesAny } from "../paths.js";
import { RULE_PARAMS } from "./params.js";
import { addedLines, APPROVER_ROLE, approvalState, humanApprovalsAtHead } from "./text.js";
import { defineRule } from "./types.js";

/** Most paths one finding carries as evidence. */
export const MAX_FINDING_PATHS = 20;

/** Most added lines the marker rule inspects in one pull request. */
export const MAX_SCANNED_LINES = 20_000;

/** Changed paths (both sides of a rename) matching a glob, sorted and bounded. */
function matching(files: readonly ChangedFile[], globs: readonly string[]): string[] {
  return changedPaths(files)
    .filter((path) => matchesAny(path, globs))
    .sort();
}

const evidence = (paths: readonly string[]): readonly string[] => paths.slice(0, MAX_FINDING_PATHS);

/** A change to source comes with a change to tests. */
export const testsChangedWithSource = defineRule({
  id: "tests-changed-with-source",
  title: "Source changes come with test changes",
  defaultMode: "off",
  params: RULE_PARAMS["tests-changed-with-source"],
  paramHelp: {
    source: "Globs of source files.",
    tests: "Globs of test files. A file matching both counts as a test.",
  },
  needs: ["files"],
  fixable: true,
  waivableBy: "maintainer",
  notice: {
    what: "Source files changed and no test did.",
    why: "This repository requires a change to source to come with a change to tests.",
    actions: ["Add or update a test that covers the change."],
  },
  check({ files }, params) {
    if (matching(files, params.tests).length > 0) return [];
    const source = matching(files, params.source);
    return source.length === 0
      ? []
      : [
          {
            message: `${String(source.length)} source file(s) changed without a test change.`,
            paths: evidence(source),
          },
        ];
  },
});

/** The pull request adds or edits a changelog entry. */
export const changelogFragmentRequired = defineRule({
  id: "changelog-fragment-required",
  title: "A changelog entry is included",
  defaultMode: "off",
  params: RULE_PARAMS["changelog-fragment-required"],
  paramHelp: {
    paths: "Globs of changelog files or fragments; one added or modified match is enough.",
    exempt: "A pull request that changes only files matching these needs no entry.",
  },
  needs: ["files"],
  fixable: true,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request has no changelog entry.",
    why: "This repository requires user-visible changes to be recorded in the changelog.",
    actions: ["Add a changelog entry or fragment."],
  },
  check({ files }, params) {
    const kept = files.filter((file) => file.status !== "removed");
    if (kept.some((file) => matchesAny(file.path, params.paths))) return [];
    const paths = changedPaths(files);
    if (paths.length === 0) return [];
    if (params.exempt.length > 0 && paths.every((path) => matchesAny(path, params.exempt))) {
      return [];
    }
    return [{ message: `No file matching ${params.paths.join(", ")} was added or modified.` }];
  },
});

/** No changed file is in a forbidden place. */
export const forbiddenPaths = defineRule({
  id: "forbidden-paths",
  title: "No forbidden path is touched",
  defaultMode: "off",
  params: RULE_PARAMS["forbidden-paths"],
  paramHelp: {
    paths: "Globs no pull request may touch; a rename counts at both paths.",
  },
  needs: ["files"],
  fixable: false,
  waivableBy: "operator",
  notice: {
    what: "The pull request touches a path this repository forbids.",
    why: "Some paths may not be changed through pull requests that Hail drives.",
    actions: [
      "Remove the change to the forbidden path, or make it in a pull request a person handles.",
    ],
  },
  check({ files }, params) {
    const hits = matching(files, params.paths);
    return hits.length === 0
      ? []
      : [
          {
            message: `${String(hits.length)} changed path(s) match a forbidden pattern.`,
            paths: evidence(hits),
          },
        ];
  },
});

/**
 * A change to a dependency manifest is approved by a human at the current
 * head. The rule looks at which files changed, not at what was added inside
 * them: any manifest change counts.
 */
export const dependencyAddedNeedsApproval = defineRule({
  id: "dependency-added-needs-approval",
  title: "Dependency changes are approved by a human",
  defaultMode: "off",
  params: RULE_PARAMS["dependency-added-needs-approval"],
  paramHelp: {
    manifests: "Globs of dependency manifests.",
    approvals:
      "Approvals of the current commit needed when a manifest changed. Who counts is the same as for `human-approvals`.",
  },
  needs: ["pr", "approval", "approverRoles", "files"],
  fixable: false,
  waivableBy: "maintainer",
  waitsForApproval: true,
  notice: {
    what: "A dependency manifest changed without a human approval of the current commit.",
    why: "This repository requires a person who may approve merges to approve every change to its dependencies.",
    actions: [
      "Ask somebody other than the author who may approve merges (a maintainer by default) to check the dependency change and approve the current head commit.",
    ],
  },
  check({ pr, approval, approverRoles, files, bots }, params) {
    const manifests = matching(files, params.manifests);
    if (manifests.length === 0) return [];
    const have = humanApprovalsAtHead(pr, approval, approverRoles, bots);
    const state = approvalState(have, params.approvals);
    if (state === "unread") return { unread: APPROVER_ROLE };
    return state === "met"
      ? []
      : [
          {
            message: `A dependency manifest changed; ${String(have.count)} of ${String(params.approvals)} required approval(s) of the current commit by people who may approve merges.`,
            paths: evidence(manifests),
          },
        ];
  },
});

/** A lockfile does not change without a manifest: resolved dependencies must not move without a reviewable declaration. */
export const lockfileOnlyChange = defineRule({
  id: "lockfile-only-change",
  title: "A lockfile does not change alone",
  defaultMode: "off",
  params: RULE_PARAMS["lockfile-only-change"],
  paramHelp: {
    lockfiles: "Globs of lockfiles.",
    manifests: "Globs of dependency manifests.",
  },
  needs: ["files"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "A lockfile changed and no dependency manifest did.",
    why: "A lockfile-only change moves the resolved dependencies without a declaration a reviewer can read.",
    actions: [
      "Check that the lockfile change is intended, or regenerate the lockfile from the manifest.",
    ],
  },
  check({ files }, params) {
    if (matching(files, params.manifests).length > 0) return [];
    const locks = matching(files, params.lockfiles);
    return locks.length === 0
      ? []
      : [
          {
            message: `${String(locks.length)} lockfile(s) changed without a manifest change.`,
            paths: evidence(locks),
          },
        ];
  },
});

/**
 * No added line matches a marker pattern (`.skip(`, `.only(`, `TODO`).
 * Patterns come from configuration and were checked when it loaded; the text
 * they run over is bounded per line and per pull request. A file whose diff
 * the code host did not include is not inspected.
 */
export const noNewSkipMarkers = defineRule({
  id: "no-new-skip-markers",
  title: "No new skip or TODO markers",
  defaultMode: "off",
  params: RULE_PARAMS["no-new-skip-markers"],
  paramHelp: {
    patterns:
      "Regular expressions looked for in added lines (case-sensitive, at most 200 characters, no backreferences or nested quantifiers).",
    paths: "Globs of the files inspected.",
  },
  needs: ["files"],
  fixable: true,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request adds a line with a skip or TODO marker.",
    why: "This repository does not accept new skipped tests, focused tests or TODO markers.",
    actions: ["Remove the marker, or finish the work it stands for."],
  },
  check({ files }, params) {
    const patterns = params.patterns.map((source) => new RegExp(source, "u"));
    const hits: string[] = [];
    let lines = 0;
    let scanned = 0;
    for (const file of files) {
      if (file.patch === undefined || file.status === "removed") continue;
      if (!matchesAny(file.path, params.paths)) continue;
      let found = 0;
      for (const line of addedLines(file.patch)) {
        if (scanned >= MAX_SCANNED_LINES) break;
        scanned += 1;
        if (patterns.some((pattern) => pattern.test(line))) found += 1;
      }
      if (found > 0) hits.push(file.path);
      lines += found;
    }
    return lines === 0
      ? []
      : [
          {
            message: `${String(lines)} added line(s) match a marker pattern.`,
            paths: evidence(hits.sort()),
          },
        ];
  },
});
