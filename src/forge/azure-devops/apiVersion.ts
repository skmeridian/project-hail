/**
 * The Azure DevOps REST API versions this adapter is written against.
 *
 * Every request carries an explicit `api-version`, so a server upgrade cannot
 * silently change a response shape under the adapter. Change a value here only
 * together with `docs/forges/azure-devops.md`, which records what was checked
 * against the vendor documentation for that version.
 */

/** Version sent to every Git endpoint (pull requests, threads, reviewers, labels, statuses, refs). */
export const API_VERSION = "7.1";

/**
 * Version sent to the policy evaluations endpoint. The vendor documents that
 * endpoint only as a preview in the 7.1 line, so it is pinned separately and a
 * rejection of the preview version surfaces as an error rather than a guess.
 */
export const POLICY_API_VERSION = "7.1-preview.1";
