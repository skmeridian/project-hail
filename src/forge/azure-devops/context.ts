import type { RepoRef } from "../types.js";
import type { AdoClient } from "./client.js";
import type { AdoLoginSource } from "./mappers.js";
import { parseAdoSlug } from "./slug.js";

/** What every Azure DevOps service object shares. */
export interface AdoContext {
  readonly client: AdoClient;
  readonly forgeId: string;
  /** Instance base URL without a trailing slash, for example the public cloud's host. */
  readonly instance: string;
  readonly loginSource: AdoLoginSource;
}

/**
 * The browser URL of a repository, which is also its HTTPS clone URL. It
 * never contains credentials; those reach `git` through its environment.
 */
export function repoWebUrl(instance: string, repo: RepoRef): string {
  const { organization, project, repository } = parseAdoSlug(repo.slug);
  const parts = [organization, project, "_git", repository].map((p, i) =>
    i === 2 ? p : encodeURIComponent(p),
  );
  return `${instance.replace(/\/+$/u, "")}/${parts.join("/")}`;
}
