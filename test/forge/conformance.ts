import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normaliseEditVersion } from "../../src/core/processedEvents.js";
import { classifyError } from "../../src/core/types.js";
import { HostError, RateLimited, commandAuthors, currentChecks } from "../../src/forge/types.js";
import type { Actor, CodeHost, ForgeCapabilities, HostErrorKind } from "../../src/forge/types.js";
import type { Comment, PrRef, RepoRef, Target } from "../../src/forge/types.js";
import type { WebhookHeaders } from "../../src/forge/types.js";

/**
 * The shared conformance suite for `CodeHost` implementations.
 *
 * It states the behavioural contract of `src/forge/types.ts` as tests, so the
 * in-memory fake and every real adapter are held to the same promises and
 * pipeline code tested against the fake behaves the same against a forge.
 *
 * An adapter runs it over a stub transport: its factory builds a `CodeHost`
 * whose stub serves the fixed world in {@link CONFORMANCE}, in the forge's own
 * wire format. Call {@link describeCodeHostConformance} from a `*.test.ts`
 * file; this file registers nothing by itself.
 *
 * The "trust fields" group holds an implementation to the fields the trust
 * decisions fail closed on: a stable account id on every account, a known
 * edit state on every comment, and the commit and producer of every check
 * result. An implementation that leaves one out still type-checks and reads
 * plausibly, but nobody holds a role and no check is current; these tests
 * are what makes that omission fail.
 */

/**
 * The world every conformance subject starts from. All values are invented.
 *
 * Nothing in it was ever edited: no comment, no description. The `bot` label
 * was applied once, by `alice`, and is still on the pull request.
 */
export const CONFORMANCE = {
  /** The default repository slug; a forge whose slugs have another shape passes its own in the options. */
  slug: "octo-org/widgets",
  defaultBranch: "main",
  /** Head of the default branch. */
  baseSha: "c".repeat(40),
  /** A branch that does not exist. */
  missingBranch: "no-such-branch",
  /** A pull request number that does not exist. */
  missingPr: 404,
  /** A commit that is not the head of any pull request. */
  staleSha: "b".repeat(40),
  /** An open, non-draft, mergeable pull request by `alice` with no approval yet. */
  open: {
    number: 7,
    title: "Add a widget",
    body: "Adds the first widget.",
    author: "alice",
    headBranch: "feature/widget",
    headSha: "a".repeat(40),
    /** Present only where the forge has pull request labels. */
    labels: ["bot"],
    /** Who applied the label, where the forge can say. */
    labelAppliedBy: "alice",
    /** A label that is not on the pull request. */
    missingLabel: "no-such-label",
    files: [
      {
        path: "src/widget.ts",
        status: "added",
        patch: "@@ -0,0 +1,2 @@\n+export const widget = 1;\n+",
      },
      { path: "docs/widget.md", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" },
    ],
    /** Conversation comments, oldest first. */
    comments: [
      { author: "alice", body: "First comment." },
      { author: "bob", body: "Second comment." },
    ],
    /** Review threads: one unresolved, one resolved (where the forge can resolve). */
    threads: [
      {
        author: "bob",
        path: "src/widget.ts",
        line: 1,
        body: "Please rename this.",
        resolved: false,
      },
      { author: "bob", path: "docs/widget.md", line: 1, body: "Typo.", resolved: true },
    ],
    /** Check results at the head commit. */
    checks: [
      { name: "ci", status: "completed", conclusion: "success" },
      { name: "lint", status: "in_progress" },
    ],
  },
  /** A closed, unmerged pull request by `bob`. */
  closed: { number: 8, title: "Abandoned change", author: "bob", headBranch: "feature/abandoned" },
} as const;

/** A forge-side failure a subject can arrange for its next request. */
export type ConformanceFailure = "rate_limited" | "transient" | "forbidden" | "truncated";

/** One webhook request as the forge would send it. */
export interface ConformanceDelivery {
  readonly rawBody: Uint8Array;
  readonly headers: WebhookHeaders;
}

/** One freshly built implementation under test, serving the {@link CONFORMANCE} world. */
export interface ConformanceSubject {
  readonly host: CodeHost;
  /**
   * The authentic webhook request the forge would send for this comment on
   * this pull request, in the forge's own wire format and signed the way the
   * subject's webhook source expects. The comment is one the suite read from
   * the host, so the request must state the same author, id and times.
   */
  commentDelivery(comment: Comment, pr: PrRef): ConformanceDelivery;
  /**
   * Makes the next forge request fail the way the forge itself would: a rate
   * limit answer, a server error, a permission error, or (for `truncated`) a
   * list the adapter cannot read to the end. Omit it and those tests are skipped.
   */
  failNext?(failure: ConformanceFailure): void;
}

/** What {@link describeCodeHostConformance} needs to know about an implementation. */
export interface ConformanceOptions {
  /** Shown in the test names. */
  readonly name: string;
  /** The capability declaration the implementation is expected to make. */
  readonly capabilities: ForgeCapabilities;
  /** Builds a fresh subject. Called once per test, so tests never share state. */
  readonly create: () => ConformanceSubject | Promise<ConformanceSubject>;
  /**
   * True (the default) when a write changes what later reads return. A stub
   * transport that only replays canned answers sets false; the tests that
   * read back after a write are then skipped, the refusal tests still run.
   */
  readonly statefulWrites?: boolean;
  /**
   * The slug of the conformance repository in the forge's own form. Defaults
   * to {@link CONFORMANCE.slug}. A forge whose slugs have more segments
   * (a group path, or organization/project/repository) passes its own, so
   * the suite never assumes `owner/name`.
   */
  readonly slug?: string;
  /**
   * True (the default) when the forge serves a pull request as diff text.
   * False when it cannot: `prs.diff` must then throw `unsupported`, never
   * return an empty or made-up diff.
   */
  readonly serverDiff?: boolean;
  /**
   * True (the default) when the forge names who produced a check result, so
   * every result must carry a `sourceId`. False when the forge's API names
   * no producer: every result must then carry none, never an invented one.
   */
  readonly checkProducers?: boolean;
  /**
   * True when the forge can say who applied a label and when, so
   * `editHistory.labelAppliedBy` must exist and answer. False (the default)
   * when it cannot: the member must be absent, which is what makes startup
   * refuse `label` consent on that forge.
   */
  readonly labelProvenance?: boolean;
  /**
   * The immutable repository id the subject serves, as `repo.stableId` must
   * return it. `null` declares that the forge has none to read: the member
   * must then be absent, and an instance refuses to serve its repositories.
   * Required, so that no adapter leaves it out unnoticed.
   */
  readonly repoId: string | null;
  /**
   * Whether a pull request names its repository by that id, which is how a
   * worker notices that the name now belongs to another repository. False
   * only for a test double that leaves it out.
   */
  readonly prRepoId?: boolean;
}

/** Asserts that an account carries a usable stable id and returns it. */
function idOf(actor: Actor, what: string): string {
  const id = actor.id;
  assert.equal(typeof id, "string", `${what} carries no account id`);
  assert.ok(id !== undefined && id.trim() !== "", `${what} carries an empty account id`);
  return id;
}

async function rejectsWith(promise: Promise<unknown>, kind: HostErrorKind): Promise<HostError> {
  let thrown: unknown;
  try {
    await promise;
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof HostError, `expected HostError(${kind}), got ${String(thrown)}`);
  assert.equal(thrown.kind, kind);
  return thrown;
}

/**
 * Registers the conformance tests for one `CodeHost` implementation. Every
 * test protects a promise of the contract: answers are complete or an error,
 * guarded writes refuse a stale head, idempotent writes are harmless twice,
 * and optional members match the capability declaration.
 */
export function describeCodeHostConformance(options: ConformanceOptions): void {
  const caps = options.capabilities;
  const stateless = options.statefulWrites === false ? "the subject does not keep writes" : false;
  const slug = options.slug ?? CONFORMANCE.slug;
  const serverDiff = options.serverDiff !== false;
  const checkProducers = options.checkProducers !== false;
  const labelProvenance = options.labelProvenance === true;
  const setup = async (): Promise<{
    host: CodeHost;
    repo: RepoRef;
    open: PrRef;
    target: Target;
    subject: ConformanceSubject;
  }> => {
    const subject = await options.create();
    const repo: RepoRef = { forgeId: subject.host.forgeId, slug };
    const open: PrRef = { repo, number: CONFORMANCE.open.number };
    return { host: subject.host, repo, open, target: { kind: "pr", ...open }, subject };
  };

  describe(`CodeHost conformance: ${options.name}`, () => {
    describe("declaration", () => {
      it("declares the expected capabilities", async () => {
        const { host } = await setup();
        assert.deepEqual(host.capabilities, caps);
        assert.match(host.instance, /^https?:\/\//u);
        assert.notEqual(host.forgeId, "");
      });

      it("offers an optional member exactly when its capability is declared", async () => {
        const { host } = await setup();
        assert.equal(host.labels !== undefined, caps.labels, "labels");
        assert.equal(host.branchSync !== undefined, caps.branchSync, "branchSync");
        assert.equal(host.mergeQueue !== undefined, caps.mergeQueue, "mergeQueue");
        // `editHistory` may also be present for label provenance alone, without the capability.
        const provenance = host.editHistory?.labelAppliedBy !== undefined;
        assert.equal(provenance, labelProvenance, "editHistory.labelAppliedBy");
        assert.equal(host.editHistory !== undefined, caps.editHistory || provenance, "editHistory");
        assert.equal(host.threads.setResolved !== undefined, caps.threadResolve, "threadResolve");
        assert.equal(host.checks.requiredFor !== undefined, caps.requiredChecks, "requiredChecks");
        assert.equal(host.reviews.requestReview !== undefined, caps.reviewerRequest, "reviewer");
        assert.equal(host.issueSource !== undefined, caps.issueSource, "issueSource");
        assert.equal(host.issueParts !== undefined, caps.issueParts, "issueParts");
      });
    });

    describe("pull request reads", () => {
      it("reads a pull request with its head commit and branches", async () => {
        const { host, open } = await setup();
        const pr = await host.prs.get(open);
        const { id, ...named } = pr.ref.repo;
        assert.deepEqual({ ...pr.ref, repo: named }, open);
        if (options.prRepoId !== false) assert.equal(id, options.repoId ?? undefined);
        assert.equal(pr.state, "open");
        assert.equal(pr.draft, false);
        assert.equal(pr.title, CONFORMANCE.open.title);
        assert.equal(pr.body, CONFORMANCE.open.body);
        assert.equal(pr.author.login, CONFORMANCE.open.author);
        assert.equal(pr.headSha, CONFORMANCE.open.headSha);
        assert.equal(pr.headBranch, CONFORMANCE.open.headBranch);
        assert.equal(pr.baseBranch, CONFORMANCE.defaultBranch);
        assert.equal(pr.headIsFork, false);
        assert.deepEqual([...pr.labels], caps.labels ? [...CONFORMANCE.open.labels] : []);
        assert.notEqual(pr.hostId, "");
        assert.ok(pr.url.startsWith(host.instance), "the url is on this instance");
        assert.notEqual(pr.inMergeQueue, true);
        // Nobody edited the body: a forge with edit history says so, any other says nothing.
        if (pr.bodyLastEditor !== undefined && pr.bodyLastEditor !== null) {
          assert.equal(pr.bodyLastEditor.login, CONFORMANCE.open.author);
        }
      });

      it("throws not_found for a missing pull request instead of returning a default", async () => {
        const { host, repo } = await setup();
        const missing = { repo, number: CONFORMANCE.missingPr };
        await rejectsWith(host.prs.get(missing), "not_found");
        await rejectsWith(host.threads.list(missing), "not_found");
      });

      it("lists pull requests by state", async () => {
        const { host, repo } = await setup();
        const numbers = async (state: "open" | "closed" | "all"): Promise<number[]> =>
          (await host.prs.list(repo, { state })).map((pr) => pr.ref.number).sort((a, b) => a - b);
        assert.deepEqual(await numbers("open"), [CONFORMANCE.open.number]);
        assert.deepEqual(await numbers("closed"), [CONFORMANCE.closed.number]);
        assert.deepEqual(await numbers("all"), [
          CONFORMANCE.open.number,
          CONFORMANCE.closed.number,
        ]);
      });

      it("filters the list by head branch", async () => {
        const { host, repo } = await setup();
        const found = await host.prs.list(repo, { headBranch: CONFORMANCE.open.headBranch });
        assert.deepEqual(
          found.map((pr) => pr.ref.number),
          [CONFORMANCE.open.number],
        );
        assert.deepEqual(await host.prs.list(repo, { headBranch: CONFORMANCE.missingBranch }), []);
      });

      it("reports every changed file, and a size that agrees with the file list", async () => {
        const { host, open } = await setup();
        const files = await host.prs.files(open);
        assert.deepEqual(
          files.map((file) => [file.path, file.status]).sort(),
          CONFORMANCE.open.files.map((file) => [file.path, file.status]).sort(),
        );
        const size = await host.prs.size(open);
        assert.equal(size.changedFiles, files.length);
      });

      it("serves the diff, or says unsupported where the forge has none", async () => {
        const { host, open } = await setup();
        if (!serverDiff) {
          await rejectsWith(host.prs.diff(open), "unsupported");
          return;
        }
        const diff = await host.prs.diff(open);
        for (const file of CONFORMANCE.open.files) assert.ok(diff.includes(file.path), file.path);
      });

      it("reports mergeability without guessing", async () => {
        const { host, open } = await setup();
        const mergeability = await host.prs.mergeability(open);
        assert.equal(mergeability.conflicts, "none");
        assert.notEqual(mergeability.draft, true, "the pull request is not a draft");
        assert.notEqual(mergeability.inMergeQueue, true, "the pull request is not queued");
      });
    });

    describe("conversation, reviews and checks", () => {
      it("lists comments oldest first", async () => {
        const { host, target } = await setup();
        const comments = await host.comments.list(target);
        assert.deepEqual(
          comments.map((entry) => [entry.author.login, entry.body]),
          CONFORMANCE.open.comments.map((entry) => [entry.author, entry.body]),
        );
        const ids = new Set(comments.map((entry) => entry.id));
        assert.equal(ids.size, comments.length, "comment ids are unique");
      });

      it("returns null, not an error, for a comment that is gone", async () => {
        const { host, repo, target } = await setup();
        assert.equal(await host.comments.get(repo, "999999999", target), null);
        const [first] = await host.comments.list(target);
        assert.ok(first !== undefined);
        assert.equal((await host.comments.get(repo, first.id, target))?.body, first.body);
      });

      it("lists every review thread with its resolution state", async () => {
        const { host, open } = await setup();
        const threads = await host.threads.list(open);
        assert.deepEqual(
          threads.map((thread) => [thread.path, thread.body]).sort(),
          CONFORMANCE.open.threads.map((thread) => [thread.path, thread.body]).sort(),
        );
        if (!caps.threadResolve) return;
        assert.deepEqual(
          threads.filter((thread) => thread.resolved).map((thread) => thread.body),
          CONFORMANCE.open.threads.filter((thread) => thread.resolved).map((thread) => thread.body),
        );
      });

      it("reports no approval when nobody approved", async () => {
        const { host, open } = await setup();
        const summary = await host.reviews.approvals(open);
        assert.notEqual(summary.state, "approved");
        assert.deepEqual(summary.approvers, []);
      });

      it("reports one current result per producer and check name at a commit", async () => {
        const { host, repo } = await setup();
        const runs = await host.checks.atCommit(repo, CONFORMANCE.open.headSha);
        // Two producers may report under one name; one producer reports a name once.
        const keys = new Set(runs.map((run) => JSON.stringify([run.sourceId ?? null, run.name])));
        assert.equal(keys.size, runs.length, "one result per producer and name");
        const byName = new Map(runs.map((run) => [run.name, run]));
        for (const run of runs) {
          const stated = run.headSha ?? CONFORMANCE.open.headSha;
          assert.equal(stated, CONFORMANCE.open.headSha, "a result is for the commit asked about");
        }
        if (!caps.checks) return;
        assert.equal(byName.get("ci")?.status, "completed");
        assert.equal(byName.get("ci")?.conclusion, "success");
        assert.notEqual(byName.get("lint")?.status, "completed");
        assert.notEqual(byName.get("lint")?.conclusion, "success");
      });
    });

    describe("trust fields", () => {
      it("carries a stable account id on every account, the same one wherever the account appears", async () => {
        const { host, repo, open, target } = await setup();
        const ids = new Map<string, Set<string>>();
        const see = (actor: Actor, what: string): void => {
          const known = ids.get(actor.login) ?? new Set<string>();
          ids.set(actor.login, known.add(idOf(actor, what)));
        };
        see((await host.prs.get(open)).author, "the pull request author");
        for (const pr of await host.prs.list(repo, { state: "all" })) {
          see(pr.author, `the author of listed pull request ${String(pr.ref.number)}`);
        }
        const comments = await host.comments.list(target);
        for (const comment of comments) see(comment.author, `the author of comment ${comment.id}`);
        const [first] = comments;
        assert.ok(first !== undefined);
        const one = await host.comments.get(repo, first.id, target);
        assert.ok(one !== null);
        see(one.author, "the author of a comment read by id");
        for (const thread of await host.threads.list(open)) {
          assert.ok(thread.author !== null, `thread ${thread.id} has no author`);
          see(thread.author, `the author of thread ${thread.id}`);
        }
        idOf(await host.identity.whoami(), "the bot account");

        for (const [login, seen] of ids) {
          assert.equal(seen.size, 1, `${login} has one account id, got ${[...seen].join(", ")}`);
        }
        const alice = [...(ids.get(CONFORMANCE.open.author) ?? [])][0];
        const bob = [...(ids.get(CONFORMANCE.closed.author) ?? [])][0];
        assert.ok(alice !== undefined && bob !== undefined);
        assert.notEqual(alice, bob, "two accounts never share an id");
      });

      it("reports a comment nobody edited as unedited, so its author can give a command", async () => {
        const { host, repo, target } = await setup();
        const comments = await host.comments.list(target);
        assert.equal(comments.length, CONFORMANCE.open.comments.length);
        const check = (comment: (typeof comments)[number]): void => {
          // Null means the edit state is unknown or the comment was edited: neither is true here.
          const authors = commandAuthors(comment);
          assert.ok(authors !== null, `comment ${comment.id} does not read as unedited`);
          assert.deepEqual(
            authors.map((author) => author.login),
            [comment.author.login],
          );
          for (const author of authors) idOf(author, `the command author of ${comment.id}`);
        };
        for (const comment of comments) check(comment);
        const [first] = comments;
        assert.ok(first !== undefined);
        const one = await host.comments.get(repo, first.id, target);
        assert.ok(one !== null);
        check(one);
      });

      it("binds every check result to the commit, so results at the head are current", async (t) => {
        const { host, repo } = await setup();
        if (!caps.checks) return t.skip("no checks capability");
        const head = CONFORMANCE.open.headSha;
        const runs = await host.checks.atCommit(repo, head);
        for (const run of runs) {
          assert.equal(run.headSha, head, `check ${run.name} does not name its commit`);
        }
        // `currentChecks` is what the gate uses: a result without its commit never gets through.
        assert.deepEqual(
          currentChecks(runs, head)
            .map((run) => run.name)
            .sort(),
          CONFORMANCE.open.checks.map((check) => check.name).sort(),
        );
        assert.deepEqual(currentChecks(runs, CONFORMANCE.staleSha), []);
      });

      it("names the producer of every check result, or of none where the forge names none", async (t) => {
        const { host, repo } = await setup();
        if (!caps.checks) return t.skip("no checks capability");
        const runs = await host.checks.atCommit(repo, CONFORMANCE.open.headSha);
        assert.ok(runs.length > 0);
        for (const run of runs) {
          if (checkProducers) {
            assert.ok(
              run.sourceId !== undefined && run.sourceId.trim() !== "",
              `check ${run.name} does not name its producer`,
            );
          } else {
            assert.equal(run.sourceId, undefined, `check ${run.name} names a producer`);
          }
        }
      });

      it("normalises a comment webhook with the author's account id and the version polling would see", async () => {
        const { host, repo, open, target, subject } = await setup();
        const [first] = await host.comments.list(target);
        assert.ok(first !== undefined);
        const delivery = subject.commentDelivery(first, open);
        assert.equal(host.webhooks.verify(delivery.rawBody, delivery.headers), true);
        const event = host.webhooks.parse(delivery.rawBody, delivery.headers);
        assert.ok(event !== null, "a comment on a pull request is an event");
        assert.equal(event.kind, "comment");
        // The immutable id is extra: some adapters report it.
        assert.deepEqual({ forgeId: event.repo.forgeId, slug: event.repo.slug }, repo);
        assert.equal(event.payload.pr, open.number);
        assert.equal(event.payload.commentId, first.id, "the id a read of the comment has");
        // Without the id the event is ignored as `author-unidentified`.
        assert.equal(event.payload.authorId, idOf(first.author, "the comment author"));
        // Polling versions a comment by its update time, else its creation time. The
        // webhook must state the same instant, or one comment is taken in twice.
        const version = event.payload.editVersion;
        assert.ok(version !== undefined && version !== "", "the event carries no editVersion");
        assert.equal(
          normaliseEditVersion(version),
          normaliseEditVersion(first.updatedAt ?? first.createdAt),
        );
      });

      it("says who applied a label, and nothing for a label that is not there", async (t) => {
        const { host, target, open } = await setup();
        const history = host.editHistory;
        if (history?.labelAppliedBy === undefined) return t.skip("no label provenance");
        const [label] = CONFORMANCE.open.labels;
        const grant = await history.labelAppliedBy(target, label);
        assert.ok(grant !== null, "the label is on the pull request");
        assert.equal(grant.actor.login, CONFORMANCE.open.labelAppliedBy);
        const id = idOf(grant.actor, "the account that applied the label");
        assert.equal(id, (await host.prs.get(open)).author.id, "the same id as elsewhere");
        assert.ok(!Number.isNaN(Date.parse(grant.at)), "the time of the grant is a real time");
        assert.equal(await history.labelAppliedBy(target, CONFORMANCE.open.missingLabel), null);
      });
    });

    describe("repository and identity", () => {
      it("reads the repository's immutable id, or declares that it cannot", async () => {
        const { host, repo } = await setup();
        const { repoId } = options;
        if (repoId === null) return assert.equal("stableId" in host.repo, false);
        const read = host.repo.stableId?.(repo);
        assert.ok(read !== undefined, "the member is missing and not declared so");
        assert.equal(await read, repoId);
      });

      it("names the repository of a pull request by the same id, read alone or in a list", async () => {
        const { host, repo, open } = await setup();
        const { repoId } = options;
        if (repoId === null || options.prRepoId === false) return;
        // Asked with an id that is out of date: the answer carries the one that holds now.
        const stale = { ...repo, id: "an-old-id" };
        assert.equal((await host.prs.get({ ...open, repo: stale })).ref.repo.id, repoId);
        const listed = await host.prs.list(stale, { state: "open" });
        assert.ok(listed.length > 0);
        for (const pr of listed) assert.equal(pr.ref.repo.id, repoId);
      });

      it("reads the default branch and branch heads, with null for a missing branch", async () => {
        const { host, repo } = await setup();
        assert.equal(await host.repo.defaultBranch(repo), CONFORMANCE.defaultBranch);
        assert.equal(
          await host.repo.branchHead(repo, CONFORMANCE.defaultBranch),
          CONFORMANCE.baseSha,
        );
        assert.equal(
          await host.repo.branchHead(repo, CONFORMANCE.open.headBranch),
          CONFORMANCE.open.headSha,
        );
        assert.equal(await host.repo.branchHead(repo, CONFORMANCE.missingBranch), null);
      });

      it("builds clone and web URLs that carry no credential", async () => {
        const { host, repo, target } = await setup();
        const clone = new URL(host.repo.cloneUrl(repo));
        assert.equal(clone.username, "");
        assert.equal(clone.password, "");
        assert.equal(clone.search, "");
        for (const url of [host.repo.webUrl(target), host.repo.webUrl({ kind: "repo", repo })]) {
          const parsed = new URL(url);
          assert.equal(parsed.username + parsed.password, "");
        }
      });

      it("recognises its own account", async () => {
        const { host } = await setup();
        const me = await host.identity.whoami();
        assert.notEqual(me.login, "");
        assert.equal(host.identity.isSelf(me.login), true);
        assert.equal(host.identity.isSelf(CONFORMANCE.open.author), false);
        assert.equal(
          host.identity.isBotAccount({ login: CONFORMANCE.open.author, isBot: false }),
          false,
        );
      });

      it("rejects an unauthenticated webhook without throwing", async () => {
        const { host } = await setup();
        const body = new TextEncoder().encode("{not json");
        assert.equal(host.webhooks.verify(body, {}), false);
        assert.equal(host.webhooks.verify(new Uint8Array(), { authorization: "Basic !!" }), false);
      });
    });

    describe("guarded writes", () => {
      it("refuses to merge when the head is not the expected commit", async () => {
        const { host, open } = await setup();
        const merge = host.prs.merge(open, {
          method: "squash",
          expectedHead: CONFORMANCE.staleSha,
        });
        await rejectsWith(merge, "head_moved");
        assert.equal((await host.prs.get(open)).state, "open");
      });

      it("refuses to approve when the head is not the expected commit", async () => {
        const { host, open } = await setup();
        const approve = host.reviews.approve(open, "ok", { expectedHead: CONFORMANCE.staleSha });
        await rejectsWith(approve, "head_moved");
        assert.notEqual((await host.reviews.approvals(open)).state, "approved");
      });

      it("refuses a server-side branch update from a stale head", async (t) => {
        const { host, open } = await setup();
        if (host.branchSync === undefined) return t.skip("no branchSync capability");
        await rejectsWith(host.branchSync.updateFromBase(open, CONFORMANCE.staleSha), "head_moved");
      });

      it("refuses to enqueue a stale head", async (t) => {
        const { host, open } = await setup();
        if (host.mergeQueue === undefined) return t.skip("no mergeQueue capability");
        await rejectsWith(host.mergeQueue.enqueue(open, CONFORMANCE.staleSha), "head_moved");
      });

      it("throws unsupported for drafts where the forge has none", async (t) => {
        const { host, open } = await setup();
        if (caps.drafts !== "none") return t.skip("the forge has drafts");
        await rejectsWith(host.prs.setDraft(open, true), "unsupported");
      });
    });

    describe("writes that are read back", { skip: stateless }, () => {
      it("merges at the expected head and reports the pull request merged", async () => {
        const { host, open } = await setup();
        await host.prs.merge(open, { method: "squash", expectedHead: CONFORMANCE.open.headSha });
        assert.equal((await host.prs.get(open)).state, "merged");
        const again = host.prs.merge(open, {
          method: "squash",
          expectedHead: CONFORMANCE.open.headSha,
        });
        await assert.rejects(again, HostError, "a second merge is an error, never a second merge");
      });

      it("approves at the expected head", async (t) => {
        const { host, open } = await setup();
        if (caps.approvals === "none") return t.skip("the forge has no approvals");
        await host.reviews.approve(open, "ok", { expectedHead: CONFORMANCE.open.headSha });
        const summary = await host.reviews.approvals(open);
        assert.equal(summary.state, "approved");
        const [record] = summary.approvers;
        assert.ok(record !== undefined);
        assert.equal(host.identity.isSelf(record.approver.login), true);
        if (caps.approvals === "commit-bound")
          assert.equal(record.commit, CONFORMANCE.open.headSha);
      });

      it("posts a comment that later reads return, after the existing ones, and that is no review thread", async () => {
        const { host, repo, open, target } = await setup();
        const threads = await host.threads.list(open);
        const posted = await host.comments.post(target, "A notice.");
        const bodies = (await host.comments.list(target)).map((entry) => entry.body);
        assert.equal(bodies.at(-1), "A notice.");
        assert.equal(bodies.length, CONFORMANCE.open.comments.length + 1);
        // The merge gate waits for every thread, so a review Hail posts must never become one.
        assert.deepEqual(await host.threads.list(open), threads);
        assert.equal((await host.comments.get(repo, posted.id, target))?.body, "A notice.");
        assert.equal(host.identity.isSelf(posted.author.login), true);
      });

      it("adds and removes labels idempotently", async (t) => {
        const { host, target } = await setup();
        const labels = host.labels;
        if (labels === undefined) return t.skip("no labels capability");
        await labels.add(target, ["ready"]);
        await labels.add(target, ["ready"]);
        assert.deepEqual((await labels.list(target)).sort(), ["bot", "ready"]);
        await labels.remove(target, ["ready"]);
        await labels.remove(target, ["ready"]);
        assert.deepEqual(await labels.list(target), ["bot"]);
      });

      it("replies in a review thread and resolves it where the forge can", async () => {
        const { host, open } = await setup();
        const before = (await host.threads.list(open)).find((thread) => !thread.resolved);
        assert.ok(before !== undefined);
        await host.threads.reply(open, before.id, "Renamed.");
        const replied = (await host.threads.list(open)).find((thread) => thread.id === before.id);
        assert.deepEqual(
          replied?.replies.map((reply) => [reply.body, reply.published]),
          [["Renamed.", true]],
        );
        if (host.threads.setResolved === undefined) return;
        await host.threads.setResolved(open, before.id, true);
        const after = (await host.threads.list(open)).find((thread) => thread.id === before.id);
        assert.equal(after?.resolved, true);
      });

      it("toggles the draft flag where the forge has drafts", async (t) => {
        const { host, open } = await setup();
        if (caps.drafts === "none") return t.skip("the forge has no drafts");
        await host.prs.setDraft(open, true);
        assert.equal((await host.prs.get(open)).draft, true);
        await host.prs.setDraft(open, false);
        const pr = await host.prs.get(open);
        assert.equal(pr.draft, false);
        assert.equal(pr.title, CONFORMANCE.open.title);
      });
    });

    describe("failures", () => {
      const withFailure = async (
        t: { skip(reason: string): void },
        failure: ConformanceFailure,
        run: (host: CodeHost, open: PrRef) => Promise<unknown>,
      ): Promise<unknown> => {
        const { host, open, subject } = await setup();
        if (subject.failNext === undefined) {
          t.skip("the subject cannot inject failures");
          return undefined;
        }
        subject.failNext(failure);
        try {
          await run(host, open);
        } catch (err) {
          return err;
        }
        return assert.fail(`expected the call to fail with ${failure}`);
      };

      it("surfaces a rate limit as RateLimited with a reset time", async (t) => {
        const err = await withFailure(t, "rate_limited", (host, open) => host.prs.get(open));
        if (err === undefined) return;
        assert.ok(err instanceof RateLimited);
        assert.ok(!Number.isNaN(err.resetAt.getTime()), "resetAt is a real time");
        assert.deepEqual(classifyError(err), { retryClass: "rate-limited", retryAt: err.resetAt });
      });

      it("surfaces a server error as transient", async (t) => {
        const err = await withFailure(t, "transient", (host, open) => host.prs.get(open));
        if (err === undefined) return;
        assert.ok(err instanceof HostError);
        assert.equal(err.kind, "transient");
        assert.equal(classifyError(err).retryClass, "transient");
      });

      it("surfaces a permission error as forbidden, which is final", async (t) => {
        const err = await withFailure(t, "forbidden", (host, open) =>
          host.comments.post({ kind: "pr", ...open }, "A notice."),
        );
        if (err === undefined) return;
        assert.ok(err instanceof HostError);
        assert.equal(err.kind, "forbidden");
        assert.equal(classifyError(err).retryClass, "fatal");
      });

      it("throws truncated rather than return a partial thread list", async (t) => {
        const err = await withFailure(t, "truncated", (host, open) => host.threads.list(open));
        if (err === undefined) return;
        assert.ok(err instanceof HostError);
        assert.equal(err.kind, "truncated");
      });
    });
  });
}
