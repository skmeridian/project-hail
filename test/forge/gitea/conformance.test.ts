import { createHmac } from "node:crypto";

import { GITEA_CAPABILITIES, createGiteaCodeHost } from "../../../src/forge/gitea/codeHost.js";
import type { GiteaFlavor } from "../../../src/forge/gitea/context.js";
import { createGiteaTokenProvider } from "../../../src/forge/gitea/tokens.js";
import { describeCodeHostConformance } from "../conformance.js";
import type { ConformanceSubject } from "../conformance.js";
import { GiteaStubServer, account } from "./conformanceServer.js";

const WEBHOOK_SECRET = "invented-webhook-secret";

function subject(flavor: GiteaFlavor): ConformanceSubject {
  const server = new GiteaStubServer();
  const host = createGiteaCodeHost({
    forgeId: "forge",
    defaultForgeId: "main",
    baseUrl: "https://forge.example",
    flavor,
    transport: server,
    tokens: createGiteaTokenProvider({ bot: "invented-bot-token" }),
    botLogin: "hail-bot",
    webhookSecrets: [WEBHOOK_SECRET],
  });
  return {
    host,
    failNext: (failure) => server.failNext(failure),
    commentDelivery: (comment, pr) => {
      const rawBody = new TextEncoder().encode(
        JSON.stringify({
          action: "created",
          issue: { number: pr.number },
          comment: {
            id: Number(comment.id),
            body: comment.body,
            user: account(comment.author.login),
            created_at: comment.createdAt,
            updated_at: comment.updatedAt ?? comment.createdAt,
          },
          repository: { id: 11, full_name: pr.repo.slug, name: "widgets" },
          sender: account(comment.author.login),
          is_pull: true,
        }),
      );
      return {
        rawBody,
        headers: {
          "x-gitea-delivery": "0a1b2c3d-0000-4000-8000-000000000001",
          "x-gitea-event": "issue_comment",
          "x-gitea-signature": createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex"),
        },
      };
    },
  };
}

for (const flavor of ["gitea", "forgejo"] as const) {
  describeCodeHostConformance({
    repoId: "11",
    name: `gitea adapter (${flavor})`,
    capabilities: GITEA_CAPABILITIES,
    create: () => subject(flavor),
    labelProvenance: true,
  });
}
