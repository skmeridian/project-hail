import { FAKE_WEBHOOK_HEADER, FULL_CAPABILITIES, FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { threadKeyFor } from "../../src/forge/types.js";
import type { Actor, ForgeCapabilities, NormalisedEvent } from "../../src/forge/types.js";
import { CONFORMANCE, describeCodeHostConformance } from "./conformance.js";
import type { ConformanceSubject } from "./conformance.js";

/**
 * The fake's accounts carry an id only when a test gives them one, so this
 * world gives every account one: the suite holds the fake to the trust
 * fields like any adapter.
 */
const WEBHOOK_SECRET = "invented-conformance-secret";
const account = (login: string): Actor => ({ login, id: `account-${login}` });

/** Builds a fake serving the conformance world. Adapter suites do the same through their stub transport. */
function fakeSubject(
  capabilities: Partial<ForgeCapabilities>,
  checkProducer = "app:ci",
): ConformanceSubject {
  const host = new FakeCodeHost({
    capabilities,
    botId: "account-hail-bot",
    webhookSecret: WEBHOOK_SECRET,
  });
  const repo = host.addRepo(CONFORMANCE.slug, { defaultBranch: CONFORMANCE.defaultBranch });
  host.setBranch(repo, CONFORMANCE.defaultBranch, CONFORMANCE.baseSha);
  const open = host.addPr({
    ...CONFORMANCE.open,
    author: account(CONFORMANCE.open.author),
    labels: host.capabilities.labels ? CONFORMANCE.open.labels : [],
    files: CONFORMANCE.open.files.map((file) => ({ ...file })),
  });
  host.addPr({
    ...CONFORMANCE.closed,
    author: account(CONFORMANCE.closed.author),
    state: "closed",
  });
  for (const comment of CONFORMANCE.open.comments) {
    host.addComment({ kind: "pr", ...open.ref }, account(comment.author), comment.body);
  }
  for (const thread of CONFORMANCE.open.threads) {
    host.addThread(open.ref, {
      ...thread,
      author: account(thread.author),
      resolved: host.capabilities.threadResolve && thread.resolved,
    });
  }
  for (const check of CONFORMANCE.open.checks) {
    const producer = checkProducer === "" ? {} : { sourceId: checkProducer };
    host.setCheck(repo, open.headSha, { ...check, ...producer });
  }
  host.enableMergeQueue(repo, CONFORMANCE.defaultBranch);
  return {
    host,
    failNext: (failure) => host.fail("*", failure, { times: 1 }),
    // The fake's wire format is the normalised event itself.
    commentDelivery: (comment, pr) => {
      const threadKey = threadKeyFor(pr, host.forgeId);
      const event: NormalisedEvent = {
        deliveryId: `delivery-${comment.id}`,
        event: "comment",
        action: "created",
        kind: "comment",
        repo: pr.repo,
        threadKey,
        concurrencyKey: threadKey,
        dedupeKey: `${threadKey}:comment:${comment.id}`,
        payload: {
          pr: pr.number,
          commentId: comment.id,
          author: comment.author.login,
          ...(comment.author.id === undefined ? {} : { authorId: comment.author.id }),
          editVersion: comment.updatedAt ?? comment.createdAt,
          body: comment.body,
        },
      };
      return {
        rawBody: new TextEncoder().encode(JSON.stringify(event)),
        headers: { [FAKE_WEBHOOK_HEADER]: WEBHOOK_SECRET },
      };
    },
  };
}

describeCodeHostConformance({
  repoId: "id-of-octo-org/widgets",
  prRepoId: false,
  name: "FakeCodeHost (every capability)",
  capabilities: FULL_CAPABILITIES,
  create: () => fakeSubject({}),
  labelProvenance: true,
});

const minimal: ForgeCapabilities = {
  labels: false,
  hiddenMarkers: false,
  threadResolve: false,
  drafts: "none",
  mergeHeadGuard: "emulated",
  mergeQueue: false,
  checks: true,
  requiredChecks: false,
  approvals: "unbound",
  webhookAuth: "none",
  editHistory: false,
  reviewerRequest: false,
  branchSync: false,
  issueSource: false,
  issueParts: false,
};

describeCodeHostConformance({
  repoId: "id-of-octo-org/widgets",
  prRepoId: false,
  name: "FakeCodeHost (fewest capabilities)",
  capabilities: minimal,
  // Also stands for a forge whose API names no producer of a check result.
  create: () => fakeSubject(minimal, ""),
  checkProducers: false,
});

describeCodeHostConformance({
  repoId: "id-of-octo-org/widgets",
  prRepoId: false,
  name: "FakeCodeHost (title-prefix drafts, no approvals)",
  capabilities: { ...FULL_CAPABILITIES, drafts: "title-prefix", approvals: "none" },
  create: () => fakeSubject({ drafts: "title-prefix", approvals: "none" }),
  labelProvenance: true,
});
