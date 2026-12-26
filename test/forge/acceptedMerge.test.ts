// One rule for every adapter: once the code host accepted a merge, no error of
// what is read after it is the answer to that merge. The table names each kind
// of code host, so a new one does not compile without an entry.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AdoPullRequestReads } from "../../src/forge/azure-devops/prReads.js";
import { AdoPullRequestWrites } from "../../src/forge/azure-devops/prWrites.js";
import { createBitbucketCodeHost } from "../../src/forge/bitbucket/index.js";
import { createPullWrites } from "../../src/forge/gitea/writePulls.js";
import { createGitLabApi } from "../../src/forge/gitlab/api.js";
import { gitlabPullRequestWrites } from "../../src/forge/gitlab/writes.js";
import { HostError, RateLimited, isHostError } from "../../src/forge/types.js";
import type { ForgeKind, HttpRequest, HttpTransport, PrRef } from "../../src/forge/types.js";
import type { PullRequests } from "../../src/forge/types.js";
import * as ado from "./azure-devops/support.js";
import * as bitbucket from "./bitbucket/fixtures.js";
import { StubTransport as BitbucketStub, withStatus } from "./bitbucket/stubTransport.js";
import * as gitea from "./gitea/stubTransport.js";
import { setup as github } from "./github/hostSetup.js";
import * as gh from "./github/restFixtures.js";
import * as gitlab from "./gitlab/fixtures.js";
import { StubTransport as GitLabStub, ok } from "./gitlab/stubTransport.js";

type Merge = PullRequests["merge"];

/** One adapter whose code host answers the merge with `answer` and every read before it as usual. */
interface Subject {
  readonly pr: PrRef;
  readonly head: string;
  /** Answers that accept the merge without saying what became of it, and one nobody understands. */
  readonly answers: readonly unknown[];
  build(answer: unknown, after: (transport: HttpTransport) => HttpTransport): Merge;
}

const pulls = `${ado.REPO_PATH}/pullrequests/7`;

const SUBJECTS: Record<ForgeKind, Subject> = {
  github: {
    ...{ pr: gh.pr, head: gh.HEAD, answers: [{}, { merged: true, sha: 5 }, [], "accepted"] },
    build: (answer, after) => {
      const { transport } = github();
      transport
        .on("PUT", `${gh.R}/pulls/7/merge`, { json: answer })
        .on("GET", `${gh.R}/pulls/7`, { json: gh.pullJson() });
      const { host } = github("app", { transport: after(transport) });
      return (pr, options) => host.prs.merge(pr, options);
    },
  },
  gitlab: {
    ...{ pr: gitlab.pr, head: gitlab.SHA_A, answers: [[], "accepted"] },
    build: (answer, after) => {
      const transport = after(new GitLabStub().on("PUT", `${gitlab.MR}/merge`, ok(answer)));
      const api = createGitLabApi({ transport, instance: "https://gitlab.example", forgeId: "gl" });
      return gitlabPullRequestWrites(api).merge;
    },
  },
  "azure-devops": {
    ...{ pr: ado.PR, head: ado.HEAD, answers: [ado.wirePr({ mergeStatus: "queued" }), "accepted"] },
    build: (answer, after) => {
      const stub = new ado.StubTransport()
        .on("GET", new RegExp(`^${pulls}\\?`, "u"), { json: ado.wirePr() })
        .on("PATCH", new RegExp(`^${pulls}\\?`, "u"), { json: answer });
      const ctx = ado.stubContext(after(stub));
      const reads = new AdoPullRequestReads(ctx);
      const writes = new AdoPullRequestWrites(ctx, reads, ado.BOT.id, () => Promise.resolve());
      return (pr, options) => writes.merge(pr, options);
    },
  },
  bitbucket: {
    ...{ pr: bitbucket.PR, head: bitbucket.HEAD },
    answers: [withStatus(202, {}), withStatus(200, "accepted"), withStatus(200, [])],
    build: (answer, after) => {
      const pull = `${bitbucket.BASE}/pullrequests/7`;
      const stub = new BitbucketStub()
        .on(`GET ${bitbucket.BASE}/commit/${bitbucket.HEAD_SHORT}`, bitbucket.commit())
        .on(`GET ${pull}`, bitbucket.pullRequest())
        .on(`POST ${pull}/merge`, answer);
      const { prs } = createBitbucketCodeHost({
        transport: after(stub),
        options: { forgeId: "bb", defaultForgeId: "main", botUuid: bitbucket.BOT },
        credentials: { bot: { type: "access-token", token: "invented-bot-value" } },
      });
      return (pr, options) => prs.merge(pr, options);
    },
  },
  gitea: {
    ...{ pr: { repo: gitea.repo, number: 7 }, head: "a".repeat(40), answers: [undefined, {}] },
    build: (answer, after) => {
      const { transport } = gitea.stubContext();
      transport
        .on("GET", `${gitea.R}/pulls/7`, { json: gitea.pullFixture() })
        .on("POST", `${gitea.R}/pulls/7/merge`, { json: answer });
      return createPullWrites(gitea.stubContext({ transport: after(transport) }).context).merge;
    },
  },
};

const FAILURES: readonly Error[] = [
  new HostError("forbidden", "no permission", 403),
  new HostError("not_found", "not found", 404),
  new HostError("validation", "not understood", 422),
  new RateLimited("slow down", "secondary", new Date("2026-03-01T00:00:00Z")),
  new HostError("transient", "bad gateway", 502),
];

describe("a merge that the code host accepted", () => {
  for (const [kind, subject] of Object.entries(SUBJECTS)) {
    it(`${kind}: stays unconfirmed when what comes after it cannot be read`, async () => {
      for (const answer of subject.answers) {
        for (const failure of FAILURES) {
          let merges = 0;
          const after = (inner: HttpTransport): HttpTransport => ({
            request: (request: HttpRequest) => {
              if (merges > 0 && request.method === "GET") return Promise.reject(failure);
              if (request.method !== "GET") merges += 1;
              return inner.request(request);
            },
          });
          const merge = subject.build(answer, after);
          await assert.rejects(
            async () => merge(subject.pr, { method: "squash", expectedHead: subject.head }),
            (error) => isHostError(error, "transient"),
            `${JSON.stringify(answer)} then ${failure.message}`,
          );
          assert.equal(merges, 1, "it is sent once");
        }
      }
    });
  }
});
