import { HostError } from "../types.js";
import type { PrRef, RepoRef } from "../types.js";
import { isValidRepoSlug } from "../../util/threadKey.js";

/**
 * An Azure Repos repository address. The slug form is
 * `organization/project/repository`. Project and repository names may hold
 * characters a slug may not (spaces, `#`, `:`, `@`), so each slug segment is
 * percent-encoded exactly as `encodeURIComponent` writes it.
 */
export interface AdoRepoAddress {
  readonly organization: string;
  readonly project: string;
  readonly repository: string;
}

/**
 * Parses an `organization/project/repository` slug. Throws
 * `HostError("validation")` for anything else, so a malformed slug can never
 * be turned into a request path for a different repository.
 */
export function parseAdoSlug(slug: string): AdoRepoAddress {
  const parts = slug.split("/");
  if (!isValidRepoSlug(slug) || parts.length !== 3) {
    throw new HostError(
      "validation",
      `invalid Azure DevOps repository ${JSON.stringify(slug)}: expected "organization/project/repository"`,
    );
  }
  const decoded = parts.map(decodeSegment);
  const [organization, project, repository] = decoded;
  if (organization === undefined || project === undefined || repository === undefined) {
    throw new HostError("validation", `invalid Azure DevOps repository ${JSON.stringify(slug)}`);
  }
  return { organization, project, repository };
}

/**
 * Formats an address as a slug, percent-encoding each segment. The inverse of
 * {@link parseAdoSlug}; webhook normalisation uses it so that an event and a
 * configured repository always spell the same slug.
 */
export function formatAdoSlug(address: AdoRepoAddress): string {
  const slug = [address.organization, address.project, address.repository]
    .map((part) => encodeURIComponent(part))
    .join("/");
  if (!isValidRepoSlug(slug)) {
    throw new HostError("validation", "the repository address cannot be written as a slug");
  }
  return slug;
}

function decodeSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new HostError("validation", `invalid percent-encoding in slug segment`);
  }
  // A decoded separator would let one segment address another project or repository.
  if (decoded === "" || decoded === "." || decoded === ".." || /[/\\]/u.test(decoded)) {
    throw new HostError(
      "validation",
      "a slug segment must not be empty or contain a path separator",
    );
  }
  return decoded;
}

/** `/{organization}/{project}/_apis` for a repository, each name percent-encoded. */
export function projectApiPath(address: AdoRepoAddress): string {
  return `/${encodeURIComponent(address.organization)}/${encodeURIComponent(address.project)}/_apis`;
}

/** `/{organization}/{project}/_apis/git/repositories/{repository}` for a repository. */
export function repoApiPath(repo: RepoRef): string {
  const address = parseAdoSlug(repo.slug);
  return `${projectApiPath(address)}/git/repositories/${encodeURIComponent(address.repository)}`;
}

function prNumber(pr: PrRef): string {
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) {
    throw new HostError("validation", `invalid pull request number ${String(pr.number)}`);
  }
  return String(pr.number);
}

/** The API path of one pull request, spelled as the reference documents it. Refuses a number that is not a positive integer. */
export function prApiPath(pr: PrRef): string {
  return `${repoApiPath(pr.repo)}/pullrequests/${prNumber(pr)}`;
}

/** The API path of a pull request sub-resource such as `threads`, `labels` or `reviewers/{id}`. */
export function prSubPath(pr: PrRef, resource: string): string {
  return `${repoApiPath(pr.repo)}/pullRequests/${prNumber(pr)}/${resource}`;
}

/** Strips `refs/heads/` from a ref name; other refs are returned unchanged. */
export function branchOfRef(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

/** The full ref name of a branch. Accepts a name that is already a full ref. */
export function refOfBranch(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}
