import type { RepoConfig } from "../../config/types.js";
import type { CheckRun, CodeHost, RequiredChecks } from "../../forge/types.js";
import type { Readable } from "../../pipeline/types.js";

/** Hail's own checks, told apart from another app's checks of the same names. */
export interface OwnCheckId {
  readonly names: readonly string[];
  readonly sourceId: string;
}

/** The checks Hail publishes for a repository (`checks.publish`), or null when it publishes none. */
export async function ownCheckOf(
  host: Pick<CodeHost, "checks">,
  repo: RepoConfig,
): Promise<OwnCheckId | null> {
  const { enabled, review, clear } = repo.checks.publish;
  if (!enabled || host.checks.ownSource === undefined) return null;
  const names = clear === undefined ? [review] : [review, clear];
  return { names, sourceId: await host.checks.ownSource() };
}

/** What the evaluation of the required checks takes in. */
export interface ChecksMaterial {
  readonly repo: RepoConfig;
  readonly runs: Readable<readonly CheckRun[]>;
  readonly host: Readable<RequiredChecks> | null;
}

/**
 * The material without Hail's own check, as a result and as a requirement. Pure.
 *
 * The gate asks for the same reviews by its own conditions, so nothing is
 * lost. Counted, the check would send the fixer after Hail's own verdict as
 * if a test had failed, and hold the merge for a result the gate itself is
 * about to publish.
 *
 * Invariant: only what is this producer's is left out. A requirement that
 * names another producer, and a result by one, stay.
 */
export function withoutOwnCheck(own: OwnCheckId | null, material: ChecksMaterial): ChecksMaterial {
  if (own === null) return material;
  const { repo, runs, host } = material;
  const isOwn = (name: string, sourceId: string | undefined): boolean =>
    own.names.includes(name) && (sourceId === undefined || sourceId === own.sourceId);
  return {
    repo: {
      ...repo,
      checks: {
        ...repo.checks,
        required: repo.checks.required.filter((entry) =>
          typeof entry === "string" ? !isOwn(entry, undefined) : !isOwn(entry.name, entry.source),
        ),
      },
    },
    runs: runs.ok
      ? {
          ok: true,
          value: runs.value.filter(
            (run) => !(own.names.includes(run.name) && run.sourceId === own.sourceId),
          ),
        }
      : runs,
    host:
      host?.ok === true
        ? {
            ok: true,
            value: {
              ...host.value,
              checks: host.value.checks.filter((check) => !isOwn(check.name, check.sourceId)),
            },
          }
        : host,
  };
}
