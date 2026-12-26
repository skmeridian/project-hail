import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { BodyRevision, PullRequest } from "../../forge/types.js";
import { assessBody, DEFAULT_BODY_MARKERS } from "../../pipeline/trust.js";
import type { StoredBodyState } from "../../pipeline/trust.js";
import type { BodyTrust } from "../../pipeline/types.js";
import { holdWords } from "../../util/holdTag.js";
import { toTrustPolicy } from "./access.js";

/**
 * Trust of a pull request body by its last editor, as the repository
 * configures it. Pure. The one assessment for the gate and for the agents.
 *
 * Invariant: with `trust.body_trust: none` no description is ever trusted,
 * also not one that was trusted before, and nobody lifts a hold by editing
 * it. A hold in the body counts whatever the setting says. `author` is
 * treated as `last-editor`, which trusts less.
 */
export function trustOfBody(
  config: HailConfig,
  repo: RepoConfig,
  pull: PullRequest,
  stored: StoredBodyState | null = null,
  revisions?: readonly BodyRevision[],
): BodyTrust {
  const { body, author, bodyLastEditor } = pull;
  const nobody = repo.trust.body_trust === "none";
  const policy = toTrustPolicy(config, repo);
  return assessBody(
    {
      ...{ body, author },
      stored: nobody && stored !== null ? { ...stored, trusted: false, specLines: [] } : stored,
      lastEditor: bodyLastEditor ?? null,
      editHistoryKnown: bodyLastEditor !== undefined,
      ...(revisions === undefined ? {} : { revisions }),
    },
    nobody ? { ...policy, trustedAuthors: [] } : policy,
    {
      ...DEFAULT_BODY_MARKERS,
      hold: holdWords(repo.commands.hold, repo.commands.default_hold_words),
      requireEvidence: repo.commands.require_evidence,
    },
  );
}
