/**
 * The closed list of writes the request gate lets out. Pure. A write that is
 * not described here is refused, whatever code built it.
 */
import { at } from "../../src/forge/github/json.js";
import { OWN_PREFIX, OWN_TITLE } from "./safety.js";

/** A branch or label of the tool. No other name passes, so neither the default branch nor {@link RULES_BRANCH} does. */
const own = (name: unknown): boolean =>
  typeof name === "string" && /^[a-z0-9]+(?:[/-][a-z0-9]+)*$/u.test(ownPart(name));
const ownPart = (name: string): string =>
  name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : "";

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
      own(at(body, "base")) &&
      String(at(body, "title")).startsWith(OWN_TITLE),
  },
  {
    method: "PATCH",
    path: /^\/pulls\/\d+$/u,
    body: (body) => at(body, "base") === undefined || own(at(body, "base")),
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
]);

/** Whether a GraphQL document is exactly one mutation on the list. */
export function isListedMutation(query: string): boolean {
  const name = /^\s*mutation\s*\([^)]*\)\s*\{\s*(\w+)\s*\(\s*input\s*:/u.exec(query)?.[1];
  return (
    name !== undefined &&
    MUTATIONS.has(name) &&
    query.split(/\binput\s*:/u).length === 2 &&
    query.split(/\b(?:mutation|query|subscription)\b/u).length === 2
  );
}
