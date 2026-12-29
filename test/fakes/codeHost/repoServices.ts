import { timingSafeEqual } from "node:crypto";

import { HostError, singleHeader } from "../../../src/forge/types.js";
import type { CheckRun, Checks, CiPipelines, CiReruns } from "../../../src/forge/types.js";
import type { Comments, EditHistory } from "../../../src/forge/types.js";
import type {
  Identity,
  Issue,
  IssueParts,
  Issues,
  Labels,
  NormalisedEvent,
} from "../../../src/forge/types.js";
import type { RepoGraph, RepoMeta, Sha, WebhookSource } from "../../../src/forge/types.js";
import { copy, lastEditorOf, settled } from "./world.js";
import type { World } from "./world.js";

/** The producer id of the checks the fake account publishes. */
export const OWN_SOURCE = "app:4242";

/** The header the fake's webhook source reads its shared secret from. */
export const FAKE_WEBHOOK_HEADER = "x-fake-webhook-secret";

/** Conversation comments, oldest first. Posting records which identity wrote the comment. */
export function fakeComments(world: World): Comments {
  return settled<Comments>({
    post: (target, body, options) => {
      world.enter("comments.post", target, body, options);
      const comment = {
        id: world.nextId("comment"),
        author: world.actor(options?.as),
        body,
        createdAt: world.now(),
        // Known unedited: a comment whose edit state is unknown is never a command.
        edited: false,
        ...(world.config.capabilities.editHistory ? { lastEditor: null } : {}),
      };
      world.commentsOf(target).push(comment);
      return Promise.resolve(copy(comment));
    },
    list: (target, options) => {
      world.enter("comments.list", target, options);
      const since = options?.since;
      const all = world.commentsOf(target);
      return Promise.resolve(
        copy(
          since === undefined
            ? all
            : all.filter(
                (entry) => Date.parse(entry.updatedAt ?? entry.createdAt) >= Date.parse(since),
              ),
        ),
      );
    },
    get: (repo, commentId, target) => {
      world.enter("comments.get", repo, commentId, target);
      const lists =
        target === undefined ? [...world.repo(repo).comments.values()] : [world.commentsOf(target)];
      const found = lists.flat().find((entry) => entry.id === commentId);
      return Promise.resolve(found === undefined ? null : copy(found));
    },
  });
}

/** Labels with idempotent add and remove; `add` stamps the time for `EditHistory.labelAddedAt`. */
export function fakeLabels(world: World): Labels {
  return settled<Labels>({
    list: (target) => {
      world.enter("labels.list", target);
      return Promise.resolve([...world.labelsOf(target).get()]);
    },
    add: (target, labels) => {
      world.enter("labels.add", target, labels);
      const live = world.labelsOf(target);
      const fresh = labels.filter((label) => !live.get().includes(label));
      if (fresh.length === 0) return Promise.resolve();
      const defs = world.repo(target.repo).labelDefs;
      for (const label of fresh) if (!defs.has(label)) defs.set(label, { color: "ededed" });
      live.set([...live.get(), ...new Set(fresh)]);
      if (target.kind === "pr") {
        const at = world.now();
        for (const label of fresh) {
          world.pr(target).labelAddedAt.set(label, at);
          world.pr(target).labelAddedBy.set(label, world.config.bot);
        }
      }
      return Promise.resolve();
    },
    remove: (target, labels) => {
      world.enter("labels.remove", target, labels);
      const live = world.labelsOf(target);
      if (!labels.some((label) => live.get().includes(label))) return Promise.resolve();
      live.set(live.get().filter((label) => !labels.includes(label)));
      if (target.kind === "pr") {
        for (const label of labels) {
          world.pr(target).labelAddedAt.delete(label);
          world.pr(target).labelAddedBy.delete(label);
        }
      }
      return Promise.resolve();
    },
    ensure: (repo, label) => {
      world.enter("labels.ensure", repo, label);
      const defs = world.repo(repo).labelDefs;
      if (defs.has(label.name)) return Promise.resolve("exists" as const);
      defs.set(label.name, {
        color: label.color,
        ...(label.description === undefined ? {} : { description: label.description }),
      });
      return Promise.resolve("created" as const);
    },
    // As on GitHub: found whatever the letter case, and answered as it is spelled.
    find: (repo, name) => {
      world.enter("labels.find", repo, name);
      const names = [...world.repo(repo).labelDefs.keys()];
      return Promise.resolve(
        names.find((label) => label.toLowerCase() === name.toLowerCase()) ?? null,
      );
    },
  });
}

/**
 * Check results at a commit. A commit nobody reported on has an empty list, which is not success.
 * `requiredFor` exists only when the capability says so.
 */
export function fakeChecks(world: World): Checks {
  const checks: Checks = {
    atCommit: (repo, sha, options) => {
      const { baseBranch } = options ?? {};
      world.enter("checks.atCommit", repo, sha, ...(baseBranch === undefined ? [] : [baseBranch]));
      return Promise.resolve(copy(world.repo(repo).checks.get(sha) ?? []));
    },
    ownSource: () => {
      world.enter("checks.ownSource");
      return Promise.resolve(OWN_SOURCE);
    },
    publishOwn: (repo, check) => {
      world.enter("checks.publishOwn", repo, check);
      const { name, sha, state, summary: title } = check;
      const at = world.repo(repo).checks;
      const others = (at.get(sha) ?? []).filter(
        (run) => run.name !== name || run.sourceId !== OWN_SOURCE,
      );
      const run: CheckRun = {
        ...{ name, title, headSha: sha, sourceId: OWN_SOURCE },
        ...(state === "pending"
          ? { status: "in_progress" }
          : { status: "completed", conclusion: state }),
      };
      at.set(sha, [...others, run]);
      return Promise.resolve();
    },
    annotations: (repo, id) => {
      world.enter("checks.annotations", repo, id);
      return Promise.resolve([...copy(world.repo(repo).annotations.get(id) ?? [])]);
    },
  };
  if (!world.config.capabilities.requiredChecks) return settled(checks);
  return settled<Checks>({
    ...checks,
    requiredFor: (repo, branch) => {
      world.enter("checks.requiredFor", repo, branch);
      const none = { checks: [], unread: null };
      return Promise.resolve(copy(world.repo(repo).requiredChecks.get(branch) ?? none));
    },
  });
}

/** Repository facts and URL building. URLs never carry a credential. */
export function fakeRepoMeta(world: World, cloneUrl?: string): RepoMeta {
  const base = world.config.instance;
  return settled<RepoMeta>(
    {
      stableId: (repo) => {
        world.enter("repo.stableId", repo);
        return Promise.resolve(world.repo(repo).id);
      },
      isPublic: (repo) => {
        world.enter("repo.isPublic", repo);
        return Promise.resolve(world.repo(repo).isPublic);
      },
      defaultBranch: (repo) => {
        world.enter("repo.defaultBranch", repo);
        return Promise.resolve(world.repo(repo).defaultBranch);
      },
      branchHead: (repo, branch) => {
        world.enter("repo.branchHead", repo, branch);
        return Promise.resolve(world.repo(repo).branches.get(branch) ?? null);
      },
      fileAt: (repo, path, commit, maxBytes) => {
        world.enter("repo.fileAt", repo, path, commit);
        const text = world.repo(repo).files.get(`${commit}:${path}`);
        if (text === undefined) return Promise.resolve(null);
        const bytes = Buffer.byteLength(text);
        return Promise.resolve(
          bytes > maxBytes ? { kind: "too-large", bytes } : { kind: "text", text, bytes },
        );
      },
      deleteBranch: (repo, branch, expectedHead) => {
        world.enter("repo.deleteBranch", repo, branch, expectedHead);
        const tip = world.repo(repo).branches.get(branch);
        // Already gone, as the GitHub adapter: a second delete is success.
        if (tip === undefined) return Promise.resolve();
        if (tip !== expectedHead) throw new HostError("head_moved", "the branch moved", 409);
        world.repo(repo).branches.delete(branch);
        return Promise.resolve();
      },
      cloneUrl: (repo) => cloneUrl ?? `${base}/${repo.slug}.git`,
      prHeadRefspec: (pr) => `refs/pull/${String(pr.number)}/head`,
      webUrl: (target) => {
        const root = `${base}/${target.repo.slug}`;
        if (target.kind === "repo") return root;
        if (target.kind === "commit") return `${root}/commit/${target.sha}`;
        return `${root}/${target.kind === "pr" ? "pulls" : "issues"}/${String(target.number)}`;
      },
    },
    ["cloneUrl", "prHeadRefspec", "webUrl"],
  );
}

/** The bot and operator accounts. Credentials are obviously fake and differ per call. */
export function fakeIdentity(world: World): Identity {
  const bare = (login: string): string => login.toLowerCase().replace(/\[bot\]$/u, "");
  return settled<Identity>(
    {
      whoami: (as, repo) => {
        world.enter("identity.whoami", as, repo);
        return Promise.resolve(copy(world.actor(as)));
      },
      account: (id, repo) => {
        world.enter("identity.account", id, repo);
        return Promise.resolve(copy(world.accounts.get(id) ?? null));
      },
      isSelf: (login) => bare(login) === bare(world.config.bot.login),
      isBotAccount: (actor) => actor.isBot === true || actor.login.toLowerCase().endsWith("[bot]"),
      gitCredentials: (repo, as) => {
        world.enter("identity.gitCredentials", repo, as);
        world.repo(repo);
        return Promise.resolve({
          username: as === "operator" ? world.config.operator.login : "x-access-token",
          password: world.nextId("fake-git-credential"),
        });
      },
      pushCredentials: (repo, as) => {
        world.enter("identity.pushCredentials", repo, as);
        world.repo(repo);
        return Promise.resolve({
          username: as === "operator" ? world.config.operator.login : "x-access-token",
          password: world.nextId("fake-push-credential"),
          use: "push" as const,
        });
      },
      rateBudget: (repo) => {
        world.enter("identity.rateBudget", repo);
        return Promise.resolve(copy(world.budgets));
      },
    },
    ["isSelf", "isBotAccount"],
  );
}

/** Issues, for the planned builder. */
export function fakeIssues(world: World): Issues {
  return settled<Issues>({
    get: (ref) => {
      world.enter("issues.get", ref);
      const record = world.repo(ref.repo).issues.get(ref.number);
      return Promise.resolve(record === undefined ? null : copy(record.issue));
    },
    list: (repo, filter) => {
      world.enter("issues.list", repo, filter);
      const state = filter?.state ?? "open";
      const wanted = filter?.labels ?? [];
      const matches = [...world.repo(repo).issues.values()]
        .map((record) => record.issue)
        .filter((issue) => state === "all" || issue.state === state)
        .filter((issue) => wanted.every((label) => issue.labels.includes(label)));
      return Promise.resolve(copy(matches));
    },
    create: (repo, input) => {
      world.enter("issues.create", repo, input);
      const record = world.repo(repo);
      const number = record.nextNumber;
      record.nextNumber += 1;
      const issue: Issue = {
        ref: { repo, number },
        state: "open",
        title: input.title,
        body: input.body,
        author: world.config.bot,
        labels: [...(input.labels ?? [])],
        createdAt: world.now(),
      };
      record.issues.set(number, { issue });
      return Promise.resolve(copy(issue));
    },
    update: (ref, patch) => {
      world.enter("issues.update", ref, patch);
      const record = world.issue(ref);
      record.issue = {
        ...record.issue,
        title: patch.title ?? record.issue.title,
        body: patch.body ?? record.issue.body,
        state: patch.state ?? record.issue.state,
        updatedAt: world.now(),
      };
      return Promise.resolve();
    },
  });
}

/**
 * Parts of an issue. A marker already on one of Hail's own issues is returned
 * instead of posting another. The lookup is inlined in `create`, so that call
 * is recorded once.
 */
export function fakeIssueParts(world: World): IssueParts {
  const comment = (marker: string): string => `<!-- ${marker} -->`;
  const lookup = (
    repo: Parameters<IssueParts["findByMarker"]>[0],
    marker: string,
    since: Date,
  ): Awaited<ReturnType<IssueParts["findByMarker"]>> => {
    if (!(since instanceof Date) || Number.isNaN(since.getTime())) {
      throw new HostError("validation", "issue parts: since must be a time");
    }
    const needle = comment(marker);
    const sinceMs = since.getTime();
    const ownId = world.config.bot.id;
    const hits: number[] = [];
    let unsure = false;
    for (const item of world.repo(repo).issues.values()) {
      if (!item.issue.body.includes(needle)) continue;
      const at = Date.parse(item.issue.createdAt);
      if (Number.isNaN(at)) {
        unsure = true;
        continue;
      }
      if (at < sinceMs) continue;
      const authorId = item.issue.author.id;
      if (ownId === undefined || ownId === "" || authorId === undefined || authorId === "") {
        unsure = true;
        continue;
      }
      if (authorId !== ownId) continue;
      hits.push(item.issue.ref.number);
    }
    if (unsure) return { outcome: "unknown" };
    let number: number | null = null;
    for (const hit of hits) {
      if (number === null || hit < number) number = hit;
    }
    if (number === null) return { outcome: "none" };
    hits.sort((left, right) => left - right);
    return { outcome: "found", number, duplicate: hits.length > 1, otherNumber: hits[1] ?? null };
  };
  return settled<IssueParts>({
    create: (repo, draft) => {
      world.enter("issueParts.create", repo, draft);
      const found = lookup(repo, draft.marker, draft.since);
      if (found.outcome === "unknown") {
        throw new HostError("truncated", "Hail's own issues are not known");
      }
      if (found.outcome === "found") {
        return Promise.resolve({
          number: found.number,
          duplicate: found.duplicate,
          otherNumber: found.otherNumber,
          reason: found.otherNumber === null ? null : `duplicate-part-${String(found.otherNumber)}`,
        });
      }
      const record = world.repo(repo);
      const number = record.nextNumber;
      record.nextNumber += 1;
      const needle = comment(draft.marker);
      const issue: Issue = {
        ref: { repo, number },
        state: "open",
        title: draft.title,
        body: draft.body.includes(needle) ? draft.body : `${draft.body}\n${needle}`,
        author: world.config.bot,
        labels: [],
        createdAt: world.now(),
      };
      record.issues.set(number, { issue });
      return Promise.resolve({ number, duplicate: false, otherNumber: null, reason: null });
    },
    findByMarker: (repo, marker, since) => {
      world.enter("issueParts.findByMarker", repo, marker, since);
      return Promise.resolve(lookup(repo, marker, since));
    },
    link: (repo, parent, child) => {
      world.enter("issueParts.link", repo, parent, child);
      if (parent === child) throw new HostError("validation", "a part cannot be its own parent");
      world.issue({ repo, number: parent });
      world.issue({ repo, number: child });
      return Promise.resolve({ outcome: "linked" });
    },
    close: (repo, number) => {
      world.enter("issueParts.close", repo, number);
      const record = world.issue({ repo, number });
      if (record.issue.state !== "closed") {
        record.issue = { ...record.issue, state: "closed", updatedAt: world.now() };
      }
      return Promise.resolve();
    },
  });
}

/** Commit-graph answers from seeded commits. An unseeded answer is `not_found`, never a guess. */
export function fakeRepoGraph(world: World): RepoGraph {
  const resolve = (slugRepo: ReturnType<World["repo"]>, name: string): Sha =>
    slugRepo.branches.get(name) ?? name;
  return settled<RepoGraph>({
    behindBy: (repo, base, head) => {
      world.enter("graph.behindBy", repo, base, head);
      const record = world.repo(repo);
      const behindBy = record.behind.get(`${base}...${head}`);
      const baseSha = record.branches.get(base);
      if (behindBy === undefined || baseSha === undefined) {
        throw new HostError("not_found", `no comparison seeded for ${base}...${head}`, 404);
      }
      return Promise.resolve({ behindBy, baseSha });
    },
    isAncestor: (repo, ancestor, descendant) => {
      world.enter("graph.isAncestor", repo, ancestor, descendant);
      const record = world.repo(repo);
      const start = resolve(record, descendant);
      if (!record.commits.has(start)) {
        throw new HostError("not_found", `no commit ${start}`, 404);
      }
      const seen = new Set<Sha>();
      const stack = [start];
      for (let sha = stack.pop(); sha !== undefined; sha = stack.pop()) {
        if (sha === ancestor) return Promise.resolve(true);
        if (seen.has(sha)) continue;
        seen.add(sha);
        stack.push(...(record.commits.get(sha)?.parents ?? []));
      }
      return Promise.resolve(false);
    },
    commit: (repo, sha) => {
      world.enter("graph.commit", repo, sha);
      const found = world.repo(repo).commits.get(sha);
      if (found === undefined) throw new HostError("not_found", `no commit ${sha}`, 404);
      return Promise.resolve(copy(found));
    },
    changedFiles: (repo, base, head) => {
      world.enter("graph.changedFiles", repo, base, head);
      const found = world.repo(repo).compare.get(`${base}...${head}`);
      if (found === undefined) {
        throw new HostError("not_found", `no comparison seeded for ${base}...${head}`, 404);
      }
      return Promise.resolve(copy(found));
    },
  });
}

/** CI runs and failure logs from seeded data. Read-only. */
export function fakeCiPipelines(world: World): CiPipelines {
  return settled<CiPipelines>({
    list: (repo, filter) => {
      world.enter("ci.list", repo, filter);
      const runs = world
        .repo(repo)
        .pipelines.filter((run) => filter.headSha === undefined || run.headSha === filter.headSha)
        .filter((run) => filter.ref === undefined || run.ref === filter.ref)
        .filter((run) => filter.key === undefined || run.key === filter.key);
      return Promise.resolve(copy(runs));
    },
    failedLog: (repo, runId, maxBytes) => {
      world.enter("ci.failedLog", repo, runId, maxBytes);
      const log = world.repo(repo).pipelineLogs.get(runId);
      if (log === undefined) throw new HostError("not_found", `no log for run ${runId}`, 404);
      const bytes = Buffer.from(log, "utf8");
      return Promise.resolve(
        bytes.length <= maxBytes ? log : bytes.subarray(bytes.length - maxBytes).toString("utf8"),
      );
    },
    brokenOff: (repo, runId) => {
      world.enter("ci.brokenOff", repo, runId);
      return Promise.resolve(copy([...(world.repo(repo).brokenOffJobs.get(runId) ?? [])]));
    },
  });
}

/** The CI write capability: `rerun` puts the run back in the queue. */
export function fakeCiReruns(world: World): CiReruns {
  return settled<CiReruns>({
    rerun: (repo, runId, options) => {
      world.enter("ciReruns.rerun", repo, runId, options);
      const runs = world.repo(repo).pipelines;
      const index = runs.findIndex((run) => run.id === runId);
      const run = runs[index];
      if (run === undefined) throw new HostError("not_found", `no run ${runId}`, 404);
      runs[index] = {
        id: run.id,
        key: run.key,
        ref: run.ref,
        headSha: run.headSha,
        status: "queued",
        ...(run.attempt === undefined ? {} : { attempt: run.attempt + 1 }),
      };
      return Promise.resolve();
    },
  });
}

/** Who last edited a pull request body or title, and when a label was added. */
export function fakeEditHistory(world: World): EditHistory {
  return settled<EditHistory>({
    lastEditors: (target) => {
      world.enter("editHistory.lastEditors", target);
      if (target.kind === "issue") {
        const author = world.issue(target).issue.author;
        return Promise.resolve({ body: copy(author), title: copy(author) });
      }
      const record = world.pr(target);
      const body = record.bodies[0]?.editor ?? null;
      return Promise.resolve({ body: copy(body), title: copy(record.titleEditor) });
    },
    bodyHistory: (pull, options) => {
      world.enter("editHistory.bodyHistory", pull.ref, options);
      const record = world.pr(pull.ref);
      return Promise.resolve({ editor: lastEditorOf(record), revisions: copy(record.bodies) });
    },
    labelAddedAt: (target, label) => {
      world.enter("editHistory.labelAddedAt", target, label);
      if (target.kind === "issue") return Promise.resolve(null);
      return Promise.resolve(world.pr(target).labelAddedAt.get(label) ?? null);
    },
    labelAppliedBy: (target, label) => {
      world.enter("editHistory.labelAppliedBy", target, label);
      if (target.kind === "issue") return Promise.resolve(null);
      const record = world.pr(target);
      const actor = record.labelAddedBy.get(label);
      const at = record.labelAddedAt.get(label);
      if (actor === undefined || at === undefined || !record.pr.labels.includes(label)) {
        return Promise.resolve(null);
      }
      // The fake's accounts have no forge id of their own; derive a stable one from the login.
      return Promise.resolve({
        actor: { ...copy(actor), id: actor.id ?? `id:${actor.login}` },
        at,
      });
    },
  });
}

/**
 * The fake's webhook source: a request is authentic when the secret header
 * matches (compared in constant time), and the body is a `NormalisedEvent`
 * as JSON. `verify` never throws; `parse` rejects a malformed body.
 */
export function fakeWebhookSource(world: World): WebhookSource {
  return {
    verify: (_rawBody, headers) => {
      // A header sent twice is refused: there is no safe choice of which value to check.
      const given = Buffer.from(singleHeader(headers, FAKE_WEBHOOK_HEADER) ?? "", "utf8");
      const wanted = Buffer.from(world.config.webhookSecret, "utf8");
      return given.length === wanted.length && timingSafeEqual(given, wanted);
    },
    parse: (rawBody) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(rawBody).toString("utf8"));
      } catch (cause) {
        throw new HostError("validation", "webhook body is not JSON", undefined, { cause });
      }
      if (parsed === null) return null;
      if (typeof parsed !== "object" || !("dedupeKey" in parsed) || !("kind" in parsed)) {
        throw new HostError("validation", "webhook body is not an event");
      }
      return parsed as NormalisedEvent;
    },
  };
}
