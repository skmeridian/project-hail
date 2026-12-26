import type { Clock } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { CodeHost, ForgeRegistry, PrRef } from "../../forge/types.js";
import type { ChangeSource, CheckoutQuestion } from "../../pipeline/limits/changeSource.js";
import type { FixTotalsDeps } from "../../pipeline/limits/fixGrowth.js";
import { readChangeFacts } from "../../workspace/changeFacts.js";
import type { GitRunner } from "../../workspace/git.js";
import type { GitAuth, HostGit, Workspace, WorkspaceManager } from "../../workspace/types.js";

/** After this time the janitor removes a measuring checkout that a crash left behind. */
export const MEASURE_CHECKOUT_TTL_MS = 2 * 60 * 60_000;

/** What measuring needs: the configured forges, and the host's own checkout and git. */
export interface ChangeSourceDeps {
  readonly forges: Pick<ForgeRegistry, "get" | "defaultForgeId">;
  readonly workspaces: Pick<WorkspaceManager, "withWorkspace">;
  readonly hostGit: Pick<HostGit, "contains" | "fetchBranch">;
  readonly git: GitRunner;
  readonly clock: Pick<Clock, "now">;
}

/**
 * The {@link ChangeSource} of a running worker: reads the forge, and measures
 * in a checkout of the host's own.
 *
 * Invariants:
 * - The checkout is registered before it is created, owned by the thread
 *   with an expiry, and released when the figures are read. No agent ever
 *   runs in it.
 * - The change is compared with the merge base of the head and the base
 *   branch, as code hosts show it. Attributes and manifests are read from the
 *   base branch's tip as the remote has it now.
 * - Credentials are asked for per checkout and only reach host git.
 *
 * With per-thread workspaces the thread's checkout is locked while in use:
 * ask before a job takes its own checkout, never while it holds one.
 */
export function changeSource(
  deps: ChangeSourceDeps,
): ChangeSource & Pick<Required<FixTotalsDeps>, "isOnCodeHost"> {
  const at = (threadKey: string): { readonly host: CodeHost; readonly pr: PrRef } => {
    const pr = prRefFromThreadKey(threadKey, deps.forges.defaultForgeId);
    if (pr === null) throw new Error("the thread key names no pull request");
    return { host: deps.forges.get(pr.repo.forgeId), pr };
  };
  /** Runs `use` in a checkout of `headSha`, with the access the remote needs. */
  const inCheckout = async <T>(
    { threadKey, pull, headSha }: Pick<CheckoutQuestion, "threadKey" | "pull" | "headSha">,
    use: (workspace: Workspace, auth: GitAuth) => Promise<T>,
  ): Promise<T> => {
    const { host, pr } = at(threadKey);
    const url = host.repo.cloneUrl(pr.repo);
    // Null: the forge gives none for this repository now, and the remote is read anonymously.
    const given = await host.identity.gitCredentials(pr.repo);
    const access = given === null ? {} : { credentials: given };
    const request = {
      repo: pr.repo,
      threadKey,
      owner: { kind: "thread" as const, id: threadKey },
      expiresAt: new Date(deps.clock.now().getTime() + MEASURE_CHECKOUT_TTL_MS),
      remoteUrl: url,
      ...access,
      branch: pull.headBranch,
      headSha,
      headRef: host.repo.prHeadRefspec(pr),
    };
    return deps.workspaces.withWorkspace(request, (workspace) =>
      use(workspace, { url, ...access }),
    );
  };
  return {
    isOnCodeHost: async (threadKey, commit) => {
      const { host, pr } = at(threadKey);
      const pull = await host.prs.get(pr);
      const { headSha } = pull;
      if (headSha === commit) return true;
      return inCheckout({ threadKey, pull, headSha }, (workspace) =>
        deps.hostGit.contains(workspace, headSha, commit),
      );
    },
    pull: async (threadKey) => {
      const { host, pr } = at(threadKey);
      return host.prs.get(pr);
    },
    size: async (threadKey) => {
      const { host, pr } = at(threadKey);
      return host.prs.size(pr);
    },
    files: async (threadKey) => {
      const { host, pr } = at(threadKey);
      return host.prs.files(pr);
    },
    checkout: ({ lockfiles, ...question }: CheckoutQuestion) =>
      inCheckout(question, async (workspace, auth) => {
        const { baseBranch } = question.pull;
        const baseSha = await deps.hostGit.fetchBranch(workspace, baseBranch, auth);
        const { files, ...tree } = await readChangeFacts(deps.git, workspace, {
          baseSha,
          lockfiles,
        });
        return { baseSha, files, tree };
      }),
  };
}
