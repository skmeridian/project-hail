/**
 * The closed list of writes the request gate lets out. Pure. A write that is
 * not described here is refused, whatever code built it.
 */
import { at } from "../../src/forge/github/json.js";
import { isFullCommitId } from "../../src/util/commitId.js";
import { OWN_PREFIX, OWN_TITLE, RULES_BRANCH, RULES_CHECK } from "./safety.js";

/**
 * A branch or label of the tool. No other name passes, so neither the default branch nor
 * {@link RULES_BRANCH} does. The latter may only be the base of a new pull request.
 */
const own = (name: unknown): boolean =>
  typeof name === "string" && /^[a-z0-9]+(?:[/-][a-z0-9]+)*$/u.test(ownPart(name));
const ownPart = (name: string): string =>
  name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : "";

/** A full commit id. A merge or an update without one would take whatever is there. */
const isCommit = (value: unknown): boolean => typeof value === "string" && isFullCommitId(value);

interface WriteRule {
  readonly method: string;
  /** The path below the repository, decoded. A group named `name` must be the tool's own name. */
  readonly path: RegExp;
  /** What the body must say; without it any body passes. */
  readonly body?: (body: unknown) => boolean;
}

const RULES: readonly WriteRule[] = [
  {
    method: "POST",
    path: /^\/git\/refs$/u,
    body: (body) => {
      const ref = at(body, "ref");
      return typeof ref === "string" && ref.startsWith("refs/heads/") && own(ref.slice(11));
    },
  },
  { method: "DELETE", path: /^\/git\/refs\/heads\/(?<name>.+)$/u },
  {
    method: "PUT",
    path: /^\/contents\/(?<name>.+)\.txt$/u,
    body: (body) => own(at(body, "branch")),
  },
  {
    method: "POST",
    path: /^\/pulls$/u,
    body: (body) =>
      own(at(body, "head")) &&
      (own(at(body, "base")) || at(body, "base") === RULES_BRANCH) &&
      String(at(body, "title")).startsWith(OWN_TITLE),
  },
  {
    method: "PATCH",
    path: /^\/pulls\/\d+$/u,
    body: (body) => at(body, "base") === undefined || own(at(body, "base")),
  },
  // The base of a pull request is one of the tool's branches or the prepared one, by the rules above.
  {
    method: "PUT",
    path: /^\/pulls\/\d+\/merge$/u,
    body: (body) => isCommit(at(body, "sha")),
  },
  {
    method: "PUT",
    path: /^\/pulls\/\d+\/update-branch$/u,
    body: (body) => isCommit(at(body, "expected_head_sha")),
  },
  {
    method: "POST",
    path: /^\/statuses\/(?:[0-9a-f]{40}|[0-9a-f]{64})$/u,
    body: (body) => at(body, "context") === RULES_CHECK,
  },
  { method: "POST", path: /^\/pulls\/\d+\/(?:comments|reviews)$/u },
  { method: "POST", path: /^\/issues\/\d+\/comments$/u },
  { method: "DELETE", path: /^\/(?:pulls|issues)\/comments\/\d+$/u },
  {
    method: "POST",
    path: /^\/issues\/\d+\/labels$/u,
    body: (body) => {
      const labels = at(body, "labels");
      return Array.isArray(labels) && labels.every(own);
    },
  },
  { method: "DELETE", path: /^\/issues\/\d+\/labels\/(?<name>.+)$/u },
  { method: "POST", path: /^\/labels$/u, body: (body) => own(at(body, "name")) },
  { method: "DELETE", path: /^\/labels\/(?<name>.+)$/u },
];

/** Whether a REST write is on the list. `path` is what follows the repository, still encoded. */
export function isListedWrite(method: string, path: string, body: unknown): boolean {
  let plain: string;
  try {
    plain = decodeURIComponent(path);
  } catch {
    return false;
  }
  return RULES.some((rule) => {
    const match = rule.method === method ? rule.path.exec(plain) : null;
    if (match === null) return false;
    const name = match.groups?.["name"];
    return (name === undefined || own(name)) && (rule.body?.(body) ?? true);
  });
}

/**
 * The mutations of the adapter that the steps use. They name what they change
 * by an id that does not show the repository; the token does, which is made
 * for this one alone.
 */
const MUTATIONS: ReadonlySet<string> = new Set([
  "convertPullRequestToDraft",
  "markPullRequestReadyForReview",
  "addPullRequestReviewThreadReply",
  "submitPullRequestReview",
  "resolveReviewThread",
  "unresolveReviewThread",
  "dequeuePullRequest",
]);

/** The one way the adapter calls `updateRefs`: one ref, from a commit it names. */
const ONE_REF =
  /refUpdates:\s*\[\{ name: \$name, beforeOid: \$expected, afterOid: \$zero \}\]\s*\}/u;

/** `updateRefs` may do one thing: delete a branch of the tool at a commit it names. */
const isOwnDeletion = (query: string, variables: unknown): boolean => {
  const name = at(variables, "name");
  return (
    ONE_REF.test(query) &&
    typeof name === "string" &&
    name.startsWith("refs/heads/") &&
    own(name.slice(11)) &&
    isCommit(at(variables, "expected")) &&
    /^(?:0{40}|0{64})$/u.test(String(at(variables, "zero")))
  );
};

/** An entry in the queue ends in a merge, so like one it must name the commit. */
const namesHead = (query: string, variables: unknown): boolean =>
  /\bexpectedHeadOid: \$head\b/u.test(query) && isCommit(at(variables, "head"));

/** Whether a GraphQL document is exactly one mutation on the list. */
export function isListedMutation(query: string, variables: unknown): boolean {
  const name = /^\s*mutation\s*\([^)]*\)\s*\{\s*(\w+)\s*\(\s*input\s*:/u.exec(query)?.[1];
  return (
    name !== undefined &&
    (MUTATIONS.has(name) ||
      (name === "updateRefs" && isOwnDeletion(query, variables)) ||
      (name === "enqueuePullRequest" && namesHead(query, variables))) &&
    query.split(/\binput\s*:/u).length === 2 &&
    query.split(/\b(?:mutation|query|subscription)\b/u).length === 2
  );
}
