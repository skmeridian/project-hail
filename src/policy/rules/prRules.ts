/** Rules over the pull request itself: its title, description, labels, branch, approvals and commits. */
import { globToRegExp } from "../paths.js";
import { RULE_PARAMS } from "./params.js";
import { APPROVER_ROLE, approvalState, humanApprovalsAtHead, visibleText } from "./text.js";
import { defineRule } from "./types.js";
import type { RuleCommit } from "./types.js";

const TITLE = /^([a-z][a-z0-9-]*)(?:\(([^()\r\n]+)\))?!?: \S/u;

/** The title follows Conventional Commits: `type(scope): subject`. */
export const conventionalTitle = defineRule({
  id: "conventional-title",
  title: "The title follows Conventional Commits",
  defaultMode: "off",
  params: RULE_PARAMS["conventional-title"],
  paramHelp: {
    types: "Accepted types.",
    require_scope: "`true`: a `(scope)` is mandatory.",
    scopes: "Accepted scopes. Empty: any scope.",
  },
  needs: ["pr"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request title is not a Conventional Commits title.",
    why: "This repository requires titles of the form `type(scope): subject`, because the title becomes the merge commit message.",
    actions: ["Edit the title, for example `fix(widgets): handle an empty list`."],
  },
  check({ pr }, params) {
    const match = TITLE.exec(pr.title.slice(0, 300));
    if (match === null)
      return [{ message: "The title is not of the form `type(scope): subject`." }];
    const [, type = "", scope] = match;
    if (!params.types.includes(type)) {
      return [{ message: `The title's type is not one of: ${params.types.join(", ")}.` }];
    }
    if (scope === undefined) {
      return params.require_scope ? [{ message: "The title has no `(scope)`." }] : [];
    }
    return params.scopes.length > 0 && !params.scopes.includes(scope)
      ? [{ message: `The title's scope is not one of: ${params.scopes.join(", ")}.` }]
      : [];
  },
});

/** The description says something. */
export const descriptionNotEmpty = defineRule({
  id: "description-not-empty",
  title: "The description is not empty",
  defaultMode: "off",
  params: RULE_PARAMS["description-not-empty"],
  paramHelp: {
    min_length: "Fewest characters, not counting HTML comments and surrounding whitespace.",
  },
  needs: ["pr"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request has no description.",
    why: "This repository requires a description, so a reviewer knows what the change is for.",
    actions: ["Edit the description and say what the change does and why."],
  },
  check({ pr }, params) {
    const length = visibleText(pr.body).trim().length;
    return length >= params.min_length
      ? []
      : [{ message: `The description is shorter than ${String(params.min_length)} character(s).` }];
  },
});

const ISSUE_REFERENCE = /(?<![&#\w])#[0-9]+\b|[\w.-]#[0-9]+\b|\/issues\/[0-9]+\b/u;
const ISSUE_KEYWORD =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+(?:[\w./:-]{0,200})?(?:#|\/issues\/)[0-9]+\b/iu;

/** The description names an issue. */
export const linkedIssue = defineRule({
  id: "linked-issue",
  title: "The description links an issue",
  defaultMode: "off",
  params: RULE_PARAMS["linked-issue"],
  paramHelp: {
    require_keyword:
      "`true`: a closing keyword (`Closes #123`, `Fixes …`, `Resolves …`) is needed; a bare `#123` is not enough.",
  },
  needs: ["pr"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request description links no issue.",
    why: "This repository requires every pull request to name the issue it belongs to.",
    actions: ["Edit the description and add a reference such as `Closes #123`."],
  },
  check({ pr }, params) {
    const body = visibleText(pr.body);
    const pattern = params.require_keyword ? ISSUE_KEYWORD : ISSUE_REFERENCE;
    if (pattern.test(body)) return [];
    return [
      {
        message: params.require_keyword
          ? "The description has no closing keyword followed by an issue reference."
          : "The description has no issue reference.",
      },
    ];
  },
});

/** The pull request carries the configured labels. Labels compare without regard to case. */
export const requiredLabels = defineRule({
  id: "required-labels",
  title: "Required labels are present",
  defaultMode: "off",
  params: RULE_PARAMS["required-labels"],
  paramHelp: {
    labels: "The labels.",
    match: "`all`: every label must be present. `any`: one is enough.",
  },
  needs: ["labels"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "The pull request lacks a required label.",
    why: "This repository requires certain labels before a merge.",
    actions: ["Add the missing label."],
  },
  check({ labels }, params) {
    const present = new Set(labels.map((label) => label.toLowerCase()));
    const missing = params.labels.filter((label) => !present.has(label.toLowerCase()));
    if (params.match === "any") {
      return missing.length < params.labels.length
        ? []
        : [{ message: `None of these labels is present: ${params.labels.join(", ")}.` }];
    }
    return missing.length === 0 ? [] : [{ message: `Missing label(s): ${missing.join(", ")}.` }];
  },
});

/** The head branch has an accepted name. */
export const branchNaming = defineRule({
  id: "branch-naming",
  title: "The branch name matches a pattern",
  defaultMode: "off",
  params: RULE_PARAMS["branch-naming"],
  paramHelp: {
    patterns: "Globs; the head branch must match one. `*` does not cross `/`.",
  },
  needs: ["pr"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "The branch name does not follow the repository's naming rule.",
    why: "This repository accepts pull requests only from branches with certain names.",
    actions: ["Open the pull request from a branch with an accepted name."],
  },
  check({ pr }, params) {
    const branch = pr.headBranch.slice(0, 512);
    return params.patterns.some((glob) => globToRegExp(glob).test(branch))
      ? []
      : [{ message: `The branch name matches none of: ${params.patterns.join(", ")}.` }];
  },
});

/** Enough humans approved the current head. */
export const humanApprovals = defineRule({
  id: "human-approvals",
  title: "Humans approved the current commit",
  defaultMode: "off",
  params: RULE_PARAMS["human-approvals"],
  paramHelp: {
    count:
      "Approvals needed. Only accounts that may `approve-merge` count, never the author or a bot, and only for the current commit.",
  },
  needs: ["pr", "approval", "approverRoles"],
  fixable: false,
  waivableBy: "operator",
  waitsForApproval: true,
  notice: {
    what: "The current commit lacks human approvals.",
    why: "This repository requires people who may approve merges to approve the exact commit that is merged.",
    actions: [
      "Ask somebody other than the author who may approve merges (a maintainer by default) to approve the current head commit.",
    ],
  },
  check({ pr, approval, approverRoles, bots }, params) {
    const have = humanApprovalsAtHead(pr, approval, approverRoles, bots);
    const state = approvalState(have, params.count);
    if (state === "unread") return { unread: APPROVER_ROLE };
    return state === "met"
      ? []
      : [
          {
            message: `${String(have.count)} of ${String(params.count)} required approval(s) of the current commit by people who may approve merges.`,
          },
        ];
  },
});

const SIGN_OFF = /^Signed-off-by: \S[^<>\r\n]* <([^<>\s]+)>[ \t]*$/gmu;
/** How many commits a finding names. */
const NAMED_COMMITS = 3;

/** Whether a sign-off line of the commit gives the address of its author or its committer, in any case. */
function isSignedOff({ message, emails }: RuleCommit): boolean {
  const known = new Set(emails.map((email) => email.toLowerCase()));
  const text = message.slice(0, 16_384).replace(/\r\n?/gu, "\n");
  return [...text.matchAll(SIGN_OFF)].some(([, email]) => known.has(email?.toLowerCase() ?? ""));
}

/**
 * Every commit of a person carries a `Signed-off-by:` trailer by its author or
 * its committer. A sign-off is a person's statement, so Hail makes none for
 * the commits it pushed itself.
 *
 * Invariant: the addresses are only compared. A finding names commits, never
 * an address.
 */
export const commitSignoff = defineRule({
  id: "commit-signoff",
  title: "Every commit is signed off",
  defaultMode: "off",
  params: RULE_PARAMS["commit-signoff"],
  paramHelp: { ignore_merges: "`true`: merge commits need no sign-off." },
  needs: ["commits"],
  fixable: false,
  waivableBy: "maintainer",
  notice: {
    what: "A commit has no `Signed-off-by:` line with the address of its author or committer.",
    why: "This repository requires contributors to sign off every commit.",
    actions: [
      "Sign off new commits with `git commit --signoff`.",
      "For commits that are already here, their author can rewrite the branch (`git rebase --signoff`) and push it again. Hail never rewrites history.",
    ],
  },
  check({ commits }, params) {
    const unsigned = commits.filter(
      (commit) =>
        commit.own !== true &&
        !(params.ignore_merges && commit.parents > 1) &&
        !isSignedOff(commit),
    );
    if (unsigned.length === 0) return [];
    const named = unsigned.slice(0, NAMED_COMMITS).map(({ sha }) => sha.slice(0, 12));
    const more = unsigned.length > named.length ? ", and more" : "";
    return [
      {
        message: `${String(unsigned.length)} commit(s) have no \`Signed-off-by:\` line with the address of the commit's author or committer: ${named.join(", ")}${more}.`,
      },
    ];
  },
});
