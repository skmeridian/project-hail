import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PatTokenProvider } from "../../../src/forge/azure-devops/auth.js";
import {
  AZURE_DEVOPS_CLOUD,
  azureDevOpsCapabilities,
} from "../../../src/forge/azure-devops/host.js";
import { createAzureDevOpsHost } from "../../../src/forge/azure-devops/host.js";
import type { AzureDevOpsHostConfig } from "../../../src/forge/azure-devops/host.js";
import type { CodeHost } from "../../../src/forge/types.js";
import { BOT, HEAD, PR, REPO, REPO_PATH, StubTransport, listBody, wirePr } from "./support.js";

const SECRET = "an-invented-header-secret";
const config: AzureDevOpsHostConfig = {
  forgeId: "ado",
  defaultForgeId: "main",
  bot: BOT,
  webhook: { secrets: { header: { name: "x-hail-hook-secret", value: SECRET } } },
};

function build(transport: StubTransport, overrides: Partial<AzureDevOpsHostConfig> = {}) {
  return createAzureDevOpsHost(
    { ...config, ...overrides },
    {
      transport,
      tokens: new PatTokenProvider({ bot: "invented-bot-value" }),
      now: () => new Date("2026-03-01T12:00:00Z"),
      sleep: () => Promise.resolve(),
    },
  );
}

describe("azure devops host", () => {
  it("is a CodeHost whose optional members match its capabilities", () => {
    const host: CodeHost = build(new StubTransport());
    assert.equal(host.kind, "azure-devops");
    assert.equal(host.forgeId, "ado");
    assert.equal(host.instance, AZURE_DEVOPS_CLOUD);
    assert.deepEqual(host.capabilities, {
      labels: true,
      hiddenMarkers: false,
      threadResolve: true,
      drafts: "native",
      mergeHeadGuard: "emulated",
      mergeQueue: false,
      checks: true,
      requiredChecks: false,
      approvals: "unbound",
      webhookAuth: "token-header",
      editHistory: false,
      reviewerRequest: true,
      branchSync: false,
      issueSource: false,
      issueParts: false,
    });
    assert.equal(host.labels !== undefined, host.capabilities.labels);
    assert.equal(host.threads.setResolved !== undefined, host.capabilities.threadResolve);
    assert.equal(host.reviews.requestReview !== undefined, host.capabilities.reviewerRequest);
    assert.equal(host.mergeQueue !== undefined, host.capabilities.mergeQueue);
    assert.equal(host.branchSync !== undefined, host.capabilities.branchSync);
    assert.equal(host.editHistory !== undefined, host.capabilities.editHistory);
    assert.equal(host.issues, undefined);
  });

  it("names the webhook mechanism it was configured with and refuses to exist without one", () => {
    const basic = { username: "hail", password: "an-invented-hook-password" };
    assert.equal(azureDevOpsCapabilities({ basic }).webhookAuth, "basic-auth");
    assert.throws(() => build(new StubTransport(), { webhook: { secrets: {} } }), TypeError);
  });

  it("wires reads, writes, identity and the webhook source to one instance", async () => {
    const transport = new StubTransport()
      .on("GET", new RegExp(`^${REPO_PATH}/pullrequests/7\\?`, "u"), { json: wirePr() })
      .on(
        "GET",
        new RegExp(`^${REPO_PATH}/pullRequests/7/labels\\?`, "u"),
        listBody([{ name: "bot" }]),
      );
    const host = build(transport, { instance: "https://ado.example/tfs/" });
    assert.equal(host.instance, "https://ado.example/tfs");
    const pr = await host.prs.get(PR);
    assert.equal(pr.headSha, HEAD);
    assert.equal(
      pr.url,
      "https://ado.example/tfs/octo-org/widgets-project/_git/widgets/pullrequest/7",
    );
    assert.deepEqual(await host.labels?.list({ kind: "pr", ...PR }), ["bot"]);
    assert.equal(
      host.repo.cloneUrl(REPO),
      "https://ado.example/tfs/octo-org/widgets-project/_git/widgets",
    );
    assert.equal(host.identity.isSelf(BOT.id), true);
    assert.deepEqual(await host.identity.whoami(), { login: "hail-bot", id: BOT.id, isBot: true });
    assert.equal(host.webhooks.verify(new Uint8Array(), { "x-hail-hook-secret": SECRET }), true);
    assert.equal(host.webhooks.verify(new Uint8Array(), {}), false);
    assert.equal(typeof host.extras.armAutoComplete, "function");
    assert.ok(
      transport.requests.every((request) => request.path?.includes("api-version=") === true),
    );
  });
});
