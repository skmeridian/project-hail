/**
 * What the live check tries, one step for each kind of write. Every step
 * runs on the real code host and on the fake the tests use, through the same
 * write guard, and says in fixed words what a read showed afterwards.
 */
import type { CodeHost, PrRef, RepoRef, Sha } from "../../src/forge/types.js";
import type { ServiceKey, WriteMethod } from "../../src/forge/writeOps.js";
import type { AnswerLoser } from "./answerLoser.js";
import type { GitSide } from "./gitSide.js";
import { OWN_PREFIX, OWN_TITLE } from "./safety.js";

/** The name of a write of the code host contract, such as `prs.merge`. */
export type WriteOp = { [S in ServiceKey]: `${S}.${WriteMethod<S> & string}` }[ServiceKey];

/**
 * What a step needs that the adapter has no call for. These calls prepare;
 * nothing is concluded from them.
 */
export interface Bench {
  /** Makes a branch with one commit of its own, on `from` or on the default branch. */
  makeBranch(name: string, from: Sha | null): Promise<Sha>;
  /** Puts one more commit on a branch of the run. */
  addCommit(branch: string): Promise<Sha>;
  /** Makes the two branches of a pull request change one file differently. Returns the new head. */
  makeConflict(pr: PrRef, branches: { readonly base: string; readonly head: string }): Promise<Sha>;
  /** The account the code host names as the author of a commit, or null. */
  authorOf(commit: Sha): Promise<string | null>;
  /** Reports the one check the branch with rules requires as passed, for this commit alone. */
  passCheck(commit: Sha): Promise<void>;
  /**
   * Points a new branch at `from` and writes one line into `path`, creating
   * the file or replacing the line that is there. The merge queue is what
   * carries that file onto the prepared branch.
   */
  prepareFile(branch: string, from: Sha, path: string, line: string): Promise<Sha>;
  /** Every branch of the repository, as a read of the tool. Not a method of the host. */
  branches(): Promise<readonly { readonly name: string; readonly tip: string }[]>;
  /** Loses the answer of the next merge, as {@link AnswerLoser} says. */
  readonly answers: Pick<AnswerLoser, "start" | "end">;
  /** Opens a review thread on the pull request's change. */
  openThread(pr: PrRef, head: Sha): Promise<void>;
}

/** One run on one code host. Steps leave here what later steps need. */
export interface RunContext {
  readonly host: CodeHost;
  readonly bench: Bench;
  /** Pushes through git. Missing on the fake code host, which has none. */
  readonly git?: GitSide;
  readonly repo: RepoRef;
  /** The account id Hail writes as, read from the code host. */
  readonly selfId: string;
  /** Optional existing issue, with comments, selected for the read-only issue-source check. */
  readonly issueReadNumber?: number;
  /** Names the run; part of every branch and label it makes. */
  readonly run: string;
  /** Waits a moment before the code host is asked again. */
  readonly pause: () => Promise<void>;
  baseSha?: Sha;
  headSha?: Sha;
  /** The commit that came onto the head branch after the merge. */
  movedSha?: Sha;
  /** The commits the code host wrote itself, by what they are. Who it names as their author is printed. */
  readonly hostCommits: Map<string, Sha>;
  /** Findings nobody judges, in fixed words. They are printed below the table. */
  readonly notes: string[];
  /** The pull request that conflicts with its base, and its head. */
  conflict?: { readonly pr: PrRef; readonly head: Sha };
  /** The commit the branch of the pushes is at. */
  pushedSha?: Sha;
  /** The pull request for the queue, its head, and the commit it was made on. */
  queued?: { readonly pr: PrRef; readonly head: Sha; readonly before: Sha };
  /** The commit the merge queue built for {@link queued}. Not the pull request's head. */
  queueSha?: Sha;
  pr?: PrRef;
  threadId?: string;
}

/** One thing that is tried. */
export interface Step {
  /** The write it tries, or `set-up`. */
  readonly op: WriteOp | "set-up";
  readonly what: string;
  /** How it should end: `ok`, or the kind of error that refuses it. */
  readonly expected: string;
  /** Why the fake has no answer to compare with. Then the code host is judged alone. */
  readonly noFake?: string;
  /** Tries it and says what a read showed afterwards: fixed words only, never text from the code host. */
  run(context: RunContext): Promise<string>;
}

/** Thrown by a step that cannot be tried because an earlier one did not work. */
export class NotTriedError extends Error {}

export function need<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new NotTriedError("an earlier step is missing");
  return value;
}

/** How often a read is repeated while the code host still works on a change. */
const LOOKS = 10;

/** How long the live run waits between two reads. The fake run does not wait. */
export const PAUSE_MS = 3_000;

/**
 * How long the merge queue may take, after the check is reported, before the
 * pull request is merged. {@link QUEUE_MERGE_LOOKS} pauses of {@link PAUSE_MS}.
 */
export const QUEUE_MERGE_WAIT_MS = 3 * 60 * 1000;

/** How many times the queue merge is read, so the wait is {@link QUEUE_MERGE_WAIT_MS}. */
export const QUEUE_MERGE_LOOKS = QUEUE_MERGE_WAIT_MS / PAUSE_MS;

/** Reads until `done` or `looks` times, and returns the last answer whichever it was. */
export async function settle<T>(
  { pause }: RunContext,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  looks: number = LOOKS,
): Promise<T> {
  let value = await read();
  for (let look = 1; look < looks && !done(value); look += 1) {
    await pause();
    value = await read();
  }
  return value;
}

/** The branch names of a run. */
export const branchesOf = (run: string) => ({
  base: `${OWN_PREFIX}${run}/base`,
  head: `${OWN_PREFIX}${run}/head`,
});
/** The label of a run. */
export const labelOf = (run: string): string => `${OWN_PREFIX}${run}`;

// Everything a run writes may be public: fixed, neutral and invented.
export const TITLE = `${OWN_TITLE} an invented change`;
const NEW_TITLE = `${OWN_TITLE} an invented change, with a new title`;
const NEW_BODY = "A second text.\n\nIt replaces the first one.";
const COMMENT = "An invented comment of the live check.";
const REPLY = "An invented answer of the live check.";

export const yes = (holds: boolean, words: string): string => (holds ? words : `NOT ${words}`);

/** The thread the run opened, as it is now. */
async function thread({ host, pr, threadId }: RunContext) {
  const threads = await host.threads.list(need(pr));
  return need(threads.find(({ id }) => threadId === undefined || id === threadId));
}

export const draftStep = (draft: boolean): Step => ({
  op: "prs.setDraft",
  what: draft ? "make it a draft again" : "mark it ready",
  expected: "ok",
  run: async ({ host, pr }) => {
    await host.prs.setDraft(need(pr), draft);
    const seen = (await host.prs.get(need(pr))).draft;
    return yes(seen === draft, draft ? "a draft" : "no draft");
  },
});

const resolveStep = (resolved: boolean): Step => ({
  op: "threads.setResolved",
  what: resolved ? "resolve the thread" : "open the thread again",
  expected: "ok",
  run: async (context) => {
    await context.host.threads.setResolved?.(need(context.pr), need(context.threadId), resolved);
    return yes((await thread(context)).resolved === resolved, resolved ? "resolved" : "unresolved");
  },
});

const labelStep = (method: "add" | "remove", what: string): Step => ({
  op: `labels.${method}`,
  what,
  expected: "ok",
  run: async ({ host, pr, run }) => {
    const target = { kind: "pr" as const, ...need(pr) };
    const labels = need(host.labels);
    await labels[method](target, [labelOf(run)]);
    const present = (await labels.list(target)).includes(labelOf(run));
    const wanted = method === "add";
    return yes(present === wanted, wanted ? "on it" : "off it");
  },
});

const ensureStep = (what: string): Step => ({
  op: "labels.ensure",
  what,
  expected: "ok",
  run: async ({ host, repo, run }) => {
    const labels = need(host.labels);
    const label = { name: labelOf(run), color: "#ededed", description: "Made by the live check" };
    const answer = await labels.ensure(repo, label);
    return `${answer}, ${yes((await labels.find?.(repo, label.name)) === label.name, "found")}`;
  },
});

const approveStep = (
  what: string,
  expected: string,
  commit: (context: RunContext) => Sha | undefined,
): Step => ({
  ...{ op: "reviews.approve", what, expected },
  run: async (context) => {
    const expectedHead = need(commit(context));
    await context.host.reviews.approve(need(context.pr), COMMENT, { expectedHead });
    return "approved";
  },
});

/** The first steps, in order: everything but moving commits. */
export const FIRST_STEPS: readonly Step[] = [
  {
    op: "set-up",
    what: "read an issue and comment editors by node id",
    expected: "ok",
    noFake: "live read only; no issue is read by the fake",
    run: async ({ host, repo, issueReadNumber }) => {
      if (issueReadNumber === undefined || host.issueSource === undefined) {
        throw new NotTriedError("no issue number or issue source");
      }
      const read = await host.issueSource.read({ repo, number: issueReadNumber });
      if (read.kind !== "issue" || read.issue.comments.length === 0) {
        throw new Error("issue read did not contain comments");
      }
      const editors = read.issue.comments.filter((comment) => comment.editorId.known).length;
      return `${String(read.issue.comments.length)} comment(s), ${String(editors)} editor id(s) read by node id; deleted comment node null + NOT_FOUND is tolerated`;
    },
  },
  {
    op: "set-up",
    what: "two branches",
    expected: "ok",
    run: async (context) => {
      const { base, head } = branchesOf(context.run);
      context.baseSha = await context.bench.makeBranch(base, null);
      context.headSha = await context.bench.makeBranch(head, context.baseSha);
      const seen = await context.host.repo.branchHead(context.repo, head);
      return yes(seen === context.headSha, "found at the new commit");
    },
  },
  {
    op: "prs.create",
    what: "open a draft pull request",
    expected: "ok",
    run: async (context) => {
      const { host, repo, run, selfId } = context;
      const head = need(context.headSha);
      const input = { title: TITLE, body: "A first text.", ...branchesOf(run), draft: true };
      context.pr = (await host.prs.create(repo, input)).ref;
      const pr = await host.prs.get(context.pr);
      return [
        pr.draft ? "a draft" : "no draft",
        yes(pr.headSha === head, "at the head"),
        yes(pr.author.id === selfId, "by Hail's account"),
      ].join(", ");
    },
  },
  draftStep(false),
  draftStep(true),
  {
    op: "prs.update",
    what: "change its title and text",
    expected: "ok",
    run: async ({ host, pr }) => {
      await host.prs.update(need(pr), { title: NEW_TITLE, body: NEW_BODY });
      const now = await host.prs.get(need(pr));
      return `${yes(now.title === NEW_TITLE, "title as sent")}, ${yes(now.body === NEW_BODY, "text as sent")}`;
    },
  },
  {
    op: "comments.post",
    what: "post a comment",
    expected: "ok",
    run: async ({ host, pr, selfId }) => {
      const target = { kind: "pr" as const, ...need(pr) };
      const { id } = await host.comments.post(target, COMMENT);
      const listed = (await host.comments.list(target)).filter((comment) => comment.id === id);
      const read = await host.comments.get(target.repo, id, target);
      return [
        `listed ${String(listed.length)} time(s)`,
        yes(read?.body === COMMENT, "text as sent"),
        yes(read?.author.id === selfId, "by Hail's account"),
      ].join(", ");
    },
  },
  ensureStep("make a label"),
  ensureStep("make the same label again"),
  labelStep("add", "put the label on"),
  labelStep("add", "put it on again"),
  labelStep("remove", "take the label off"),
  labelStep("remove", "take it off again"),
  {
    op: "set-up",
    what: "a review thread",
    expected: "ok",
    run: async (context) => {
      await context.bench.openThread(need(context.pr), need(context.headSha));
      const opened = await thread(context);
      context.threadId = opened.id;
      return opened.resolved ? "resolved" : "unresolved";
    },
  },
  {
    op: "threads.reply",
    what: "answer in the thread",
    expected: "ok",
    run: async (context) => {
      await context.host.threads.reply(need(context.pr), need(context.threadId), REPLY);
      const { replies } = await thread(context);
      const last = replies.at(-1);
      return [
        `${String(replies.length)} answer(s)`,
        yes(last?.body === REPLY, "text as sent"),
        yes(last?.published === true, "visible to others"),
      ].join(", ");
    },
  },
  resolveStep(true),
  resolveStep(false),
  approveStep("approve a commit that is not the head", "head_moved", ({ baseSha }) => baseSha),
  approveStep("approve its own pull request", "validation", ({ headSha }) => headSha),
];

const NO_ISSUES = "the GitHub adapter has no issues";
/** The writes no step tries, each with the reason. A test holds this list and the steps to the contract. */
export const NOT_TRIED: Readonly<Partial<Record<WriteOp, string>>> = {
  "reviews.requestReview": "an App cannot be asked for a review; only a user account can",
  "ciReruns.rerun": "needs Actions: write, which the App of this check does not get",
  "checks.publishOwn": "no step does it yet; the tool reports a check of its own another way",
  "issues.create": NO_ISSUES,
  "issues.update": NO_ISSUES,
  "issueParts.create": "written from the documentation; not run on GitHub",
  "issueParts.link": "written from the documentation; not run on GitHub",
  "issueParts.close": "written from the documentation; not run on GitHub",
};
