import { FULL_CAPABILITIES, FakeCodeHost } from "../fakes/fakeCodeHost.js";
import type { ForgeCapabilities } from "../../src/forge/types.js";
import { CONFORMANCE, describeCodeHostConformance } from "./conformance.js";
import type { ConformanceSubject } from "./conformance.js";

/** Builds a fake serving the conformance world. Adapter suites do the same through their stub transport. */
function fakeSubject(capabilities: Partial<ForgeCapabilities>): ConformanceSubject {
  const host = new FakeCodeHost({ capabilities });
  const repo = host.addRepo(CONFORMANCE.slug, { defaultBranch: CONFORMANCE.defaultBranch });
  host.setBranch(repo, CONFORMANCE.defaultBranch, CONFORMANCE.baseSha);
  const open = host.addPr({
    ...CONFORMANCE.open,
    labels: host.capabilities.labels ? CONFORMANCE.open.labels : [],
    files: CONFORMANCE.open.files.map((file) => ({ ...file })),
  });
  host.addPr({ ...CONFORMANCE.closed, state: "closed" });
  for (const comment of CONFORMANCE.open.comments) {
    host.addComment({ kind: "pr", ...open.ref }, comment.author, comment.body);
  }
  for (const thread of CONFORMANCE.open.threads) {
    host.addThread(open.ref, {
      ...thread,
      resolved: host.capabilities.threadResolve && thread.resolved,
    });
  }
  for (const check of CONFORMANCE.open.checks) host.setCheck(repo, open.headSha, { ...check });
  host.enableMergeQueue(repo, CONFORMANCE.defaultBranch);
  return { host, failNext: (failure) => host.fail("*", failure, { times: 1 }) };
}

describeCodeHostConformance({
  name: "FakeCodeHost (every capability)",
  capabilities: FULL_CAPABILITIES,
  create: () => fakeSubject({}),
});

const minimal: ForgeCapabilities = {
  labels: false,
  hiddenMarkers: false,
  threadResolve: false,
  drafts: "none",
  mergeHeadGuard: "emulated",
  mergeQueue: false,
  checks: true,
  approvals: "unbound",
  webhookAuth: "none",
  editHistory: false,
  reviewerRequest: false,
  branchSync: false,
};

describeCodeHostConformance({
  name: "FakeCodeHost (fewest capabilities)",
  capabilities: minimal,
  create: () => fakeSubject(minimal),
});

describeCodeHostConformance({
  name: "FakeCodeHost (title-prefix drafts, no approvals)",
  capabilities: { ...FULL_CAPABILITIES, drafts: "title-prefix", approvals: "none" },
  create: () => fakeSubject({ drafts: "title-prefix", approvals: "none" }),
});
