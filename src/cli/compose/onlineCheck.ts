import { formatPath, issueLines } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import { accountOf } from "../../config/types.js";
import type { AccountEntry, HailConfig, RepoConfig } from "../../config/types.js";
import { buildBranchName } from "../../core/buildOpen.js";
import type { Clock, Logger } from "../../core/types.js";
import type { FetchFn } from "../../forge/transport.js";
import { isHostError, isListedBot } from "../../forge/types.js";
import type { Actor, CodeHost, ForgeRegistry, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { PUSH_UNKNOWN_TEXT, standingRefusal } from "../../pipeline/gate/hostRules.js";
import { listedBots } from "./access.js";
import type { CloneAnswer, CloneProbe } from "./cloneProbe.js";
import { composeForges } from "./forges.js";
import { bytes } from "./host.js";
import { toConsentPolicy } from "./loop.js";
import { checkReadTokens } from "./readTokens.js";
import { hiddenRules } from "./requiredChecks.js";
import { ComposeError } from "./runtime.js";
import { composeSecrets } from "./secrets.js";
import { servedRepos } from "./startChecks.js";

/** What the online part of `hail config check` found, in the shape of the offline findings. */
export interface OnlineFindings {
  /** Why Hail could not work on a pull request of a repository. They fail the check. */
  readonly problems: readonly ConfigIssue[];
  readonly warnings: readonly ConfigIssue[];
  readonly notes: readonly ConfigIssue[];
}

type Found = { readonly [K in keyof OnlineFindings]: ConfigIssue[] };

/** One served repository and where its findings go. */
interface Asked {
  readonly config: HailConfig;
  readonly settings: RepoConfig;
  readonly repo: RepoRef;
  readonly host: CodeHost;
  readonly found: Found;
}

const SILENT: Logger = { event: () => undefined, child: () => SILENT };

/** The kind of a failure. Never its text, which can come from the code host. */
const why = (error: unknown): string => (isHostError(error) ? error.kind : "unexpected error");

/** Whether the question got no answer. Then nothing is known, and no setting is to blame. */
const noAnswer = (error: unknown): boolean =>
  isHostError(error, "transient") || isHostError(error, "rate_limited");

const UNREADABLE: Readonly<Record<Exclude<CloneAnswer, "readable">, string>> = {
  refused: "the code host refused git, or did not answer it",
  "no-answer": "git got no answer in time",
  "no-git": "git could not be started on this machine",
};

/** Whether git can read the repository with what the worker would give it. */
async function cloneFindings(asked: Asked, probe: CloneProbe): Promise<void> {
  const { settings, repo, host, found } = asked;
  const path = formatPath(["repos", settings.slug]);
  let credentials;
  try {
    credentials = await host.identity.gitCredentials(repo);
  } catch (error) {
    const message = `no credential for cloning could be obtained (${why(error)})`;
    found.problems.push({ path, message });
    return;
  }
  const remote = { url: host.repo.cloneUrl(repo) };
  const answer = await probe(credentials === null ? remote : { ...remote, credentials });
  const how =
    credentials === null
      ? "without a credential, because the configured one could write and is withheld outside live. " +
        "A private repository needs a GitHub App or auth.read_token"
      : credentials.access === "read"
        ? "with the credential for reading"
        : "with a credential that may also write";
  if (answer === "readable") {
    found.notes.push({ path, message: `can be cloned ${how}` });
  } else {
    const message = `cannot be cloned: ${UNREADABLE[answer]}. It was asked ${how}`;
    found.problems.push({ path, message });
  }
}

/**
 * Whether each check of `checks.queue_only` really ran in the queue. What a
 * queue built becomes the newest commit of the branch with its results, so
 * one of them that has no success there is worth a look.
 */
async function queueOnlyFindings(asked: Asked, branch: string): Promise<void> {
  const { settings, repo, host, found } = asked;
  const names = settings.checks.queue_only;
  if (names.length === 0) return;
  const path = formatPath(["repos", settings.slug, "checks", "queue_only"]);
  const warn = (message: string): void => void found.warnings.push({ path, message });
  try {
    if ((await host.mergeQueue?.enabledFor(repo, branch)) !== true) {
      warn("has no effect: the default branch uses no merge queue that Hail can see");
      return;
    }
    const tip = await host.repo.branchHead(repo, branch);
    const runs = tip === null ? [] : await host.checks.atCommit(repo, tip);
    const passed = new Set(
      runs.filter(({ conclusion }) => conclusion === "success").map(({ name }) => name),
    );
    names.forEach((name, index) => {
      if (passed.has(name)) return;
      found.warnings.push({
        path: formatPath(["repos", settings.slug, "checks", "queue_only", index]),
        message:
          "did not succeed on the newest commit of the default branch. If the merge queue does not run this check, it proves nothing, and it has to be taken out of the list",
      });
    });
  } catch (error) {
    warn(`could not be compared with what the merge queue ran (${why(error)})`);
  }
}

/** What the rules of the default branch mean for a merge by Hail, whatever the pull request. */
async function ruleFindings(asked: Asked, branch: string): Promise<void> {
  const { settings, repo, host, found } = asked;
  // `hail config check` says without --online on which code hosts Hail reads no rules.
  if (host.checks.requiredFor === undefined) return;
  const path = formatPath(["repos", settings.slug, "checks"]);
  try {
    const rules = await host.checks.requiredFor(repo, branch);
    const { mode, strategy } = settings.merge;
    const shadow = writeModeOf(host, repo) === "shadow";
    const { pushUnknown = false } = rules;
    const refusal = standingRefusal(
      {
        sources: rules.leftToHost ?? [],
        hidden: hiddenRules(rules),
        seesSignatures: host.prs.unsignedCommits !== undefined,
        ...(pushUnknown ? { pushUnknown: shadow ? "leave-open" : "refuse" } : {}),
      },
      { mode, strategy },
    );
    const onLast = rules.leftToHost?.some(({ terms }) => terms?.queueOnLast === true) === true;
    if (settings.checks.publish.enabled && onLast) {
      const message =
        "the merge queue of the default branch merges a group once its last commit passes. An entry that Hail's check stops " +
        'could still be merged with the group. Switch on "Only merge non-failing pull requests" in the merge queue rule';
      found.warnings.push({ path, message });
    }
    const every = "The gate refuses every merge into the default branch.";
    if (refusal !== null) found.warnings.push({ path, message: `${every} ${refusal.message}` });
    const unknown = rules.unevaluated?.length ?? 0;
    if (unknown > 0) {
      const message = `${every} It has ${String(unknown)} rule(s) that Hail read and cannot evaluate`;
      found.warnings.push({ path, message });
    }
    if (refusal !== null || unknown > 0) return;
    if (pushUnknown) {
      const message =
        `${PUSH_UNKNOWN_TEXT} In shadow mode this stays an open condition: Hail says at best that it would merge ` +
        "once that is known. In live mode it would refuse every merge into the default branch until its account may write contents";
      found.warnings.push({ path, message });
    }
    const parts = rules.unread?.parts.map((part) => `${part.rules} (needs ${part.permission})`);
    found.notes.push({
      path,
      message:
        parts === undefined
          ? `the rules of the default branch can be read; they require ${String(rules.checks.length)} check(s)`
          : `could not read ${parts.join(" and ")} of the default branch. The code host says that ` +
            "Hail cannot bypass them, so it enforces them itself",
    });
  } catch (error) {
    const message = `the rules of the default branch could not be asked for (${why(error)})`;
    found.warnings.push({ path, message });
  }
}

/**
 * Whether a rule asks for signed commits where Hail pushes: its commits are
 * not signed, so the code host would refuse each push. Asked for the name of
 * a branch as Hail gives one; the code host answers without there being one.
 */
async function signedPushFindings({ settings, repo, host, found }: Asked): Promise<void> {
  const pushes =
    settings.build.enabled ||
    (settings.fix.enabled && settings.roles.fix !== undefined) ||
    settings.sync.policy === "merge-base";
  if (!pushes || host.checks.requiredFor === undefined) return;
  const path = formatPath(["repos", settings.slug]);
  try {
    const { leftToHost = [] } = await host.checks.requiredFor(repo, buildBranchName(1));
    if (!leftToHost.some(({ terms }) => terms?.signed === true)) return;
    const message =
      'a rule of the repository asks for signed commits on branches such as "hail/issue-1". Hail does not sign its ' +
      "commits, so the code host would refuse what it pushes. Let the rule cover the default branch only";
    found.problems.push({ path, message });
  } catch (error) {
    const message = `could not ask whether pushed commits have to be signed (${why(error)})`;
    found.warnings.push({ path, message });
  }
}

/** Whether the label that opts a pull request in exists, spelled as configured. */
async function labelFindings({ settings, repo, host, found }: Asked): Promise<void> {
  const consent = toConsentPolicy(settings, host.capabilities);
  if (consent.mode !== "label" || host.labels?.find === undefined) return;
  const path = formatPath(["repos", settings.slug, "consent", "label"]);
  const label = JSON.stringify(consent.label);
  try {
    const name = await host.labels.find(repo, consent.label);
    if (name === consent.label) {
      found.notes.push({ path, message: `the label ${label} exists` });
    } else {
      const message =
        name === null
          ? `the repository has no label ${label}, so nobody can opt a pull request in. Create it there`
          : `the label exists in other letter case than ${label}, and Hail compares it exactly. Write it as the repository does`;
      found.problems.push({ path, message });
    }
  } catch (error) {
    const message = `could not ask for the label ${label} (${why(error)})`;
    found.warnings.push({ path, message });
  }
}

/** Whether the repository's own rules file is there and can be used. */
async function instructionFindings(asked: Asked, branch: string): Promise<void> {
  const { settings, repo, host, found } = asked;
  const { file, max_size: limit } = settings.instructions;
  if (file === undefined || host.repo.fileAt === undefined) return;
  const path = formatPath(["repos", settings.slug, "instructions", "file"]);
  const none = "so agents get no rules of the repository. Each review says so";
  try {
    const head = await host.repo.branchHead(repo, branch);
    const read = head === null ? null : await host.repo.fileAt(repo, file, head, bytes(limit));
    if (read?.kind === "text") {
      const message = `is on the default branch: ${String(read.bytes)} bytes, sent with every run of an agent`;
      found.notes.push({ path, message });
      return;
    }
    const problem = {
      "too-large": `is larger than instructions.max_size (${limit}) on the default branch`,
      "not-text": "is no text file on the default branch",
      missing: "is not on the default branch",
    }[read?.kind ?? "missing"];
    found.warnings.push({ path, message: `${problem}, ${none}` });
  } catch (error) {
    found.warnings.push({ path, message: `could not be read (${why(error)})` });
  }
}

/** A login for comparing: GitHub writes an App's account with and without `[bot]`. */
const plain = (login: string): string => login.toLowerCase().replace(/\[bot\]$/u, "");

/** Where the accounts of a role are written. `trust` is shorthand for two of them, and most files use it. */
function rolePath({ slug }: RepoConfig, role: "contributor" | "maintainer" | "operator"): string {
  const shorthand = { contributor: "command_authors", maintainer: "maintainers", operator: null };
  const short = shorthand[role];
  return formatPath(
    short === null
      ? ["repos", slug, "authz", "roles", role, "users"]
      : ["repos", slug, "trust", short],
  );
}

/** One account id a repository depends on. */
interface Named {
  readonly path: string;
  readonly entry: AccountEntry;
}

function accountsOf({ config, settings }: Asked): { maintainers: Named[]; others: Named[] } {
  const { roles } = settings.authz;
  const role = (name: keyof typeof roles): Named[] =>
    roles[name].users.map((entry) => ({ path: rolePath(settings, name), entry }));
  const forge = config.forges[settings.forge];
  const login = forge?.bot_login;
  const own: AccountEntry[] =
    forge === undefined ? [] : [{ id: forge.bot_id, ...(login === undefined ? {} : { login }) }];
  const reviewers = settings.external_review.reviewers.flatMap((name) => {
    const reviewer = config.reviewers[name];
    const accounts = reviewer !== undefined && "accounts" in reviewer ? reviewer.accounts : [];
    const path = formatPath(["reviewers", name, "accounts"]);
    return accounts.map((account) => ({ path, entry: accountOf(account) }));
  });
  return {
    maintainers: role("maintainer"),
    others: [
      ...own.map((entry) => ({ path: formatPath(["forges", settings.forge, "bot_id"]), entry })),
      ...role("contributor"),
      ...role("operator"),
      ...reviewers,
    ],
  };
}

/** Whether every configured account id is an account, and whether anybody is left whose work can be opted in. */
async function accountFindings(asked: Asked, ask: AskAccount): Promise<void> {
  const { config, settings, found } = asked;
  const look = async ({ path, entry: { id, login } }: Named): Promise<Actor | null | undefined> => {
    try {
      const account = await ask(asked, id);
      if (account === undefined) return account;
      if (account === null) {
        found.problems.push({ path, message: `the code host has no account with the id ${id}` });
      } else if (login !== undefined && plain(account.login) !== plain(login)) {
        const message = `the account ${id} has another login than the one written beside it. The id decides; check that it is the account you mean`;
        found.warnings.push({ path, message });
      }
      return account;
    } catch (error) {
      found.warnings.push({ path, message: `could not look up the account ${id} (${why(error)})` });
      return undefined;
    }
  };
  const { maintainers, others } = accountsOf(asked);
  for (const named of others) await look(named);
  await botAuthorFindings(asked, ask);
  const forge = config.forges[settings.forge];
  const bots = forge === undefined ? { ids: [], logins: [] } : listedBots(forge);
  const blocked = new Set(settings.authz.blocked.map(({ id }) => id));
  // Neither a team nor a role on the code host puts an author on the allowlist.
  let able = false;
  for (const named of maintainers) {
    const account = await look(named);
    const { id, login } = named.entry;
    const isBot =
      account?.isBot === true || isListedBot({ id, login: account?.login ?? login }, bots);
    // An account that could not be asked about is given the benefit of the doubt.
    if (account !== null && !isBot && !blocked.has(id)) able = true;
  }
  if (able) return;
  found.problems.push({
    path: rolePath(settings, "maintainer"),
    message:
      "names nobody whose pull request can be opted in: the author has to be listed here by account id, and an account that does not exist, is a bot or is in authz.blocked does not count",
  });
}

/**
 * Each `trust.bot_authors` entry, asked on its own so a login that differs or
 * an account that is not a bot is a problem. A lookup that fails is a warning.
 */
async function botAuthorFindings(asked: Asked, ask: AskAccount): Promise<void> {
  const { settings, found } = asked;
  if (settings.trust.bot_authors.length === 0) return;
  const path = formatPath(["repos", settings.slug, "trust", "bot_authors"]);
  for (const { id, login } of settings.trust.bot_authors) {
    try {
      const account = await ask(asked, id);
      if (account === undefined) {
        found.warnings.push({
          path,
          message: `could not look up the account ${id} (the code host cannot be asked)`,
        });
        continue;
      }
      if (account === null) {
        found.problems.push({ path, message: `the code host has no account with the id ${id}` });
        continue;
      }
      if (account.isBot !== true) {
        found.problems.push({ path, message: `the account ${id} is not a bot` });
      }
      if (login !== undefined && plain(account.login) !== plain(login)) {
        found.problems.push({
          path,
          message: `the account ${id} has another login than the one written beside it. The id decides; check that it is the account you mean`,
        });
      }
    } catch (error) {
      found.warnings.push({ path, message: `could not look up the account ${id} (${why(error)})` });
    }
  }
}

/** The account with an id; undefined where the code host cannot be asked. */
type AskAccount = (asked: Asked, id: string) => Promise<Actor | null | undefined>;

/** Asks each code host once per account, however many repositories name it. */
function askOnce(): AskAccount {
  const answers = new Map<string, Promise<Actor | null | undefined>>();
  return ({ host, repo }, id) => {
    const key = JSON.stringify([host.forgeId, id]);
    const answer =
      answers.get(key) ?? Promise.resolve(host.identity.account?.(id, repo) ?? undefined);
    answers.set(key, answer);
    return answer;
  };
}

/** The same finding once, although several repositories lead to it. */
function distinct(issues: readonly ConfigIssue[]): ConfigIssue[] {
  return [...new Map(issues.map((issue) => [JSON.stringify(issue), issue])).values()];
}

/**
 * Asks the code host of every served repository what a trial needs to know:
 * can it be read and cloned, can its rules be read and do they let Hail merge
 * at all, does the opt-in label exist, is every configured account an account.
 *
 * Invariants:
 * - Only reads are sent. Whether a credential can write is never tried.
 * - What could not be asked is a warning, never "all is well".
 * - Text from the code host is not repeated, except for the names of rules
 *   in the gate's own notice, which `inlineName` has cleaned.
 */
export async function trialFindings(
  config: HailConfig,
  forges: ForgeRegistry,
  probe: CloneProbe,
): Promise<OnlineFindings> {
  const found: Found = { problems: [], warnings: [], notes: [] };
  const ask = askOnce();
  for (const slug of servedRepos(config)) {
    const settings = config.repos[slug];
    if (settings === undefined) continue;
    const repo: RepoRef = { forgeId: settings.forge, slug: settings.slug };
    const asked: Asked = { config, settings, repo, host: forges.get(settings.forge), found };
    let branch: string;
    try {
      branch = await asked.host.repo.defaultBranch(repo);
    } catch (error) {
      found.problems.push({
        path: formatPath(["repos", slug]),
        message: noAnswer(error)
          ? `the code host did not answer (${why(error)}), so nothing is known about this repository. Try again later`
          : `the code host does not show this repository to Hail (${why(error)}). Check the name, and that the bot account or the App has access to it`,
      });
      continue;
    }
    await cloneFindings(asked, probe);
    await ruleFindings(asked, branch);
    await signedPushFindings(asked);
    await queueOnlyFindings(asked, branch);
    await labelFindings(asked);
    await instructionFindings(asked, branch);
    await accountFindings(asked, ask);
  }
  return {
    problems: distinct(found.problems),
    warnings: distinct(found.warnings),
    notes: distinct(found.notes),
  };
}

/** What {@link onlineFindings} needs of the process it runs in. */
export interface OnlineRuntime {
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  readonly probeClone: CloneProbe;
}

/**
 * Composes the code hosts as the worker does, looks at the read tokens as its
 * start does ({@link checkReadTokens}) and runs {@link trialFindings}. Needs
 * no database.
 *
 * @throws {ComposeError} or a secret error, naming a setting and never a value.
 */
export async function onlineFindings(
  config: HailConfig,
  runtime: OnlineRuntime,
): Promise<OnlineFindings> {
  const { env, files, fetch, clock, probeClone } = runtime;
  const secrets = composeSecrets(config, { env, files, now: () => clock.now() });
  const deps = { secrets, fetch, clock, log: SILENT };
  const forges = await composeForges(config, deps);
  const problems: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  try {
    await checkReadTokens(config, deps, {
      capabilities: new Set(["workspace"]),
      warn: (text) => {
        warnings.push({ path: "", message: text.replace(/^WARNING: /u, "").trimEnd() });
      },
    });
  } catch (error) {
    if (!(error instanceof ComposeError)) throw error;
    problems.push({ path: "", message: error.message });
  }
  const found = await trialFindings(config, forges, probeClone);
  return {
    problems: [...problems, ...found.problems],
    warnings: [...warnings, ...found.warnings],
    notes: found.notes,
  };
}

/** Findings under one heading, which says at once whether any of them is a problem. */
export function formatFindings(what: string, found: OnlineFindings): string {
  const list = (title: string, issues: readonly ConfigIssue[]): string[] =>
    issues.length === 0 ? [] : [`${title} (${String(issues.length)}):`, issueLines(issues)];
  const verdict =
    found.problems.length === 0
      ? "nothing found that keeps Hail from working"
      : "Hail could not work like this";
  return [
    "",
    `${what}: ${verdict}`,
    ...list("problems", found.problems),
    ...list("warnings", found.warnings),
    ...list("notes", found.notes),
    "",
  ].join("\n");
}

/** The text `hail config check --online` adds to its report. */
export function formatOnline({ problems, warnings, notes }: OnlineFindings): string {
  return formatFindings("asked the code hosts", { problems, warnings, notes });
}
