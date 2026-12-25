import type { HailConfig } from "../../config/types.js";
import type { JobNeed } from "../../core/types.js";
import { GitHubPatTokens, githubApiHeaders } from "../../forge/github/auth.js";
import { DEFAULT_API_URL, isClassicToken } from "../../forge/github/index.js";
import { readTokenReach, repoPath } from "../../forge/github/index.js";
import type { TokenReach } from "../../forge/github/index.js";
import { FetchTransport } from "../../forge/transport.js";
import { HostError } from "../../forge/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { ForgeDeps } from "./forges.js";
import { ComposeError } from "./runtime.js";
import { servedRepos } from "./startChecks.js";

/** How a worker says what it could not prove. */
interface ReadTokenOptions {
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly warn: (text: string) => void;
}

const INSTEAD =
  "Use a GitHub App (auth.type: app), the only way that guarantees it, " +
  "or a fine-grained token with read access only";

/** What stays unknown, said the same way whether the operator accepts it or not. */
const UNKNOWN =
  "GitHub tells what a token may do only for a classic one (ghp_...). That a fine-grained token " +
  "may write to issues or pull requests, for example, shows in no answer";

/**
 * Looks at every `auth.read_token` before a worker hands it to git.
 *
 * A clone in shadow mode gets the read token because the operator says that
 * it cannot write. A token that can write would give shadow mode a way to
 * push, so the worker starts only when GitHub shows that this one cannot.
 * Where GitHub does not tell, the operator can accept that for the forge
 * (`accept_unproven_read_token`), and every start says so.
 *
 * Invariants:
 * - It only reads. Whether a token can write is never found out by writing.
 * - It fails closed: "not known" is not "read-only". Without a usable answer
 *   the worker does not start, and accepting an unproven token never lets in
 *   one that is seen to write.
 * - A message names settings and scopes, never a value.
 *
 * A worker without the `workspace` capability clones nothing and asks nothing.
 *
 * @throws {ComposeError} naming the setting and what to use instead.
 */
export async function checkReadTokens(
  config: HailConfig,
  deps: ForgeDeps,
  options: ReadTokenOptions,
): Promise<void> {
  if (!options.capabilities.has("workspace")) return;
  const served = servedRepos(config);
  for (const [forgeId, { kind, auth, base_url: baseUrl }] of Object.entries(config.forges)) {
    if (kind !== "github" || auth.type !== "token" || auth.read_token === undefined) continue;
    const repos = served.filter((slug) => config.repos[slug]?.forge === forgeId);
    if (repos.length === 0) continue;
    const setting = `forges.${forgeId}.auth.read_token`;
    const value = await deps.secrets.read(auth.read_token);
    if (value.trim() === (await deps.secrets.read(auth.token)).trim()) {
      throw new ComposeError(
        `${setting} is the same token as auth.token, which writes. ${INSTEAD}`,
      );
    }
    const transport = new FetchTransport({
      baseUrl: baseUrl ?? DEFAULT_API_URL,
      fetch: deps.fetch,
      clock: deps.clock,
      tokens: new GitHubPatTokens({ botToken: () => value, botTokenSetting: setting }),
      defaultHeaders: githubApiHeaders(),
    });
    const token = { classic: isClassicToken(value) };
    let proved = false;
    const unseen: string[] = [];
    for (const slug of repos) {
      const reach = await reachIn(transport, { forgeId, slug }, token, setting);
      if (reach === null) unseen.push(slug);
      if (reach?.kind === "writes") {
        throw new ComposeError(
          `${setting} must not be able to write: it ${reach.because}. ${INSTEAD}`,
        );
      }
      // The scopes come with every answer and hold for the whole token, so one answer proves it.
      if (reach?.kind === "reads-only") proved = true;
    }
    if (proved) continue;
    const hidden =
      unseen.length === 0 ? "" : ` The token does not see ${unseen.join(", ")} at all.`;
    const accept = `forges.${forgeId}.auth.accept_unproven_read_token`;
    if (!auth.accept_unproven_read_token) {
      throw new ComposeError(
        `nothing proves that ${setting} cannot write. ${UNKNOWN}.${hidden} Use a GitHub App ` +
          "(auth.type: app), the only way that guarantees it; or check that every permission of " +
          `the token is a read one, and set ${accept} to true`,
      );
    }
    deps.log.event("forge.read-token-unproven.warn", { forge: forgeId, unseen });
    options.warn(
      `WARNING: nothing proves that ${setting} cannot write, and ${accept} accepts that. ` +
        `${UNKNOWN}.${hidden}\n`,
    );
  }
}

/** What one repository shows about the token, or null when the token cannot see it. */
async function reachIn(
  transport: FetchTransport,
  repo: RepoRef,
  token: { readonly classic: boolean },
  setting: string,
): Promise<TokenReach | null> {
  try {
    const answer = await transport.request({ method: "GET", path: repoPath(repo), repo });
    return readTokenReach(answer, token);
  } catch (error) {
    const kind = error instanceof HostError ? error.kind : "error";
    if (kind === "not_found") return null;
    throw new ComposeError(
      `${setting} could not be checked: the code host gave no usable answer (${kind}). ` +
        "Hail does not clone with a token it could not check",
    );
  }
}
