import type { HailConfig } from "../../config/types.js";
import type { JobNeed } from "../../core/types.js";
import { GitHubPatTokens, githubApiHeaders } from "../../forge/github/auth.js";
import { DEFAULT_API_URL, readTokenReach, repoPath } from "../../forge/github/index.js";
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
  "Use a fine-grained token with read access only, or a GitHub App (auth.type: app), " +
  "which is the only way that guarantees it";

/**
 * Looks at every `auth.read_token` before a worker hands it to git.
 *
 * A clone in shadow mode gets the read token because the operator says that
 * it cannot write. A token that can write would give shadow mode a way to
 * push, so the worker does not start with one it can recognise, and says so
 * where it cannot tell.
 *
 * Invariants:
 * - It only reads. Whether a token can write is never found out by writing.
 * - It fails closed: when the code host gives no answer, the worker does not
 *   start. A repository the token cannot see is passed over, because the
 *   token cannot push to it either.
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
    let proved = true;
    for (const slug of repos) {
      const reach = await reachIn(transport, { forgeId, slug }, setting);
      if (reach?.kind === "writes") {
        throw new ComposeError(
          `${setting} must not be able to write: it ${reach.because}. ${INSTEAD}`,
        );
      }
      if (reach?.kind !== "reads-only") proved = false;
    }
    if (proved) continue;
    deps.log.event("forge.read-token-unproven.warn", { forge: forgeId });
    options.warn(
      `WARNING: nothing shows that ${setting} can write, but Hail cannot prove that it cannot: ` +
        "GitHub does not tell what a fine-grained token may do. Check that its only permissions " +
        "are read ones. Only a GitHub App (auth.type: app) guarantees it.\n",
    );
  }
}

/** What one repository shows about the token, or null when the token cannot see it. */
async function reachIn(
  transport: FetchTransport,
  repo: RepoRef,
  setting: string,
): Promise<TokenReach | null> {
  try {
    return readTokenReach(await transport.request({ method: "GET", path: repoPath(repo), repo }));
  } catch (error) {
    const kind = error instanceof HostError ? error.kind : "error";
    if (kind === "not_found") return null;
    throw new ComposeError(
      `${setting} could not be checked: the code host gave no usable answer (${kind}). ` +
        "Hail does not clone with a token it could not check",
    );
  }
}
