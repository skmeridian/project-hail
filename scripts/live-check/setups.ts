/**
 * Says how the branch with rules is set up as the code host tells it, what
 * Hail makes of it, and what a person has to switch for the next set-up. The
 * fields read here are documented thinly; a run in each set-up shows what they
 * really hold.
 */
import { ownerAndName, repoPath } from "../../src/forge/github/api.js";
import type { GitHubApi } from "../../src/forge/github/api.js";
import { at, optBool, optInt, optString, reqArray } from "../../src/forge/github/json.js";
import type { CodeHost, RepoRef } from "../../src/forge/types.js";
import { kindOf } from "./cleanup.js";
import { RULES_BRANCH, RULES_CHECK } from "./safety.js";
import { need } from "./steps.js";

const WHAT = "the test repository";

/** The documented words of `current_user_can_bypass`. No other word is printed. */
const WORDS = ["never", "always", "pull_requests_only", "exempt"] as const;
type Word = (typeof WORDS)[number] | "another word" | "nothing";

/** What the code host tells about {@link RULES_BRANCH}. */
export interface Setup {
  readonly classic: boolean;
  /** For each ruleset on the branch, whether the App may bypass it. */
  readonly rulesets: readonly Word[];
}

const FIRST = "a ruleset, with the App not on its bypass list";
const SECOND = "a ruleset, with the App on its bypass list as `always`";
const THIRD = "classic branch protection and a ruleset together";

/** The set-up found and the next one, in fixed words. Pure. */
export function nameSetup({ classic, rulesets }: Setup): readonly [found: string, next: string] {
  const all = (word: Word): boolean => rulesets.every((found) => found === word);
  if (rulesets.length === 0) return [classic ? "classic branch protection alone" : "none", FIRST];
  if (classic) return [THIRD, "nothing, this is the last one"];
  if (all("never")) return [FIRST, SECOND];
  if (all("always")) return [SECOND, `${THIRD}, with the App off the bypass list again`];
  return [`one this tool does not know (${rulesets.join(", ")})`, FIRST];
}

const PUSH_QUERY = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { refUpdateRule { viewerCanPush } }
  }
}`;

const REVIEWS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(last: 50) {
      nodes { reviews(last: 20) { nodes {
        authorCanPushToRepository
        author { ... on Bot { databaseId } ... on User { databaseId } }
      } } }
    }
  }
}`;

const told = (value: boolean | null | undefined): string =>
  value === undefined || value === null ? "not told" : value ? "yes" : "no";

/** One line on each question. A read that fails is a line too, with its kind. */
export async function describeSetup(
  api: Pick<GitHubApi, "json" | "paginate" | "graphql">,
  host: CodeHost,
  repo: RepoRef,
  selfId: number | null,
): Promise<string[]> {
  const base = repoPath(repo);
  const lines: string[] = [];
  const ask = async (what: string, read: () => Promise<string>): Promise<void> => {
    let answer: string;
    try {
      answer = await read();
    } catch (error) {
      answer = `could not be read (${kindOf(error)})`;
    }
    lines.push(`${what}: ${answer}`);
  };

  const required = async () => need(await host.checks.requiredFor?.(repo, RULES_BRANCH));
  const readSetup = async (): Promise<Setup> => {
    const branch = await api.json({
      method: "GET",
      path: `${base}/branches/${RULES_BRANCH}`,
      repo,
    });
    const path = `${base}/rules/branches/${RULES_BRANCH}`;
    const rules = await api.paginate({ method: "GET", path, repo });
    const rulesets: Word[] = [];
    for (const id of new Set(rules.map((rule) => optInt(rule, "ruleset_id", WHAT)))) {
      const one = { method: "GET", path: `${base}/rulesets/${String(id)}`, repo } as const;
      const word = optString(await api.json(one), "current_user_can_bypass", WHAT);
      rulesets.push(
        word === undefined ? "nothing" : (WORDS.find((known) => known === word) ?? "another word"),
      );
    }
    return { classic: optBool(branch, "protection.enabled", WHAT) === true, rulesets };
  };

  if ((await host.repo.branchHead(repo, RULES_BRANCH)) === null) {
    lines.push(`Set-up of ${RULES_BRANCH}: a person has not made this branch`);
  } else {
    await ask(`Set-up of ${RULES_BRANCH}`, async () => {
      const setup = await readSetup();
      const [found, next] = nameSetup(setup);
      const words = setup.rulesets.length === 0 ? "" : `; may bypass: ${setup.rulesets.join(", ")}`;
      return `${found}${words}. For the next run: ${next}`;
    });
    await ask("What Hail makes of it: it may bypass", async () => {
      const { leftToHost, unread } = await required();
      const parts = (leftToHost ?? []).map(({ mayBypass }) => told(mayBypass));
      if (unread !== null) parts.push(`${told(unread.mayBypass)}, for rules it could not read`);
      return parts.length === 0 ? "no rule left to the code host" : parts.join("; ");
    });
    await ask(`Requires the check ${RULES_CHECK}`, async () => {
      const { checks } = await required();
      return told(checks.some(({ name }) => name === RULES_CHECK));
    });
    await ask("Has a merge queue", async () =>
      told(await host.mergeQueue?.enabledFor(repo, RULES_BRANCH)),
    );
    for (const asWriter of [false, true]) {
      await ask(
        `May push there, asked with the token for ${asWriter ? "writes" : "reads"}`,
        async () => {
          const variables = { ...ownerAndName(repo), ref: `refs/heads/${RULES_BRANCH}` };
          const data = await api.graphql(PUSH_QUERY, variables, { repo, asWriter });
          return told(optBool(data, "repository.ref.refUpdateRule.viewerCanPush", WHAT));
        },
      );
    }
  }
  await ask("Reviews whose author may push, as the code host says", async () => {
    const data = await api.graphql(REVIEWS_QUERY, { ...ownerAndName(repo) }, { repo });
    const reviews = reqArray(data, "repository.pullRequests.nodes", WHAT).flatMap((pull) => [
      ...reqArray(pull, "reviews.nodes", WHAT),
    ]);
    const count = (own: boolean): string => {
      const by = reviews.filter((one) => (at(one, "author.databaseId") === selfId) === own);
      const may = by.filter((one) => at(one, "authorCanPushToRepository") === true);
      return `${String(may.length)} of ${String(by.length)}`;
    };
    return `${count(true)} by the App, ${count(false)} by others`;
  });
  return lines;
}
