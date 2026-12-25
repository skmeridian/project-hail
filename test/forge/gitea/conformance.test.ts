import { GITEA_CAPABILITIES, createGiteaCodeHost } from "../../../src/forge/gitea/codeHost.js";
import type { GiteaFlavor } from "../../../src/forge/gitea/context.js";
import { createGiteaTokenProvider } from "../../../src/forge/gitea/tokens.js";
import { describeCodeHostConformance } from "../conformance.js";
import type { ConformanceSubject } from "../conformance.js";
import { GiteaStubServer } from "./conformanceServer.js";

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
    webhookSecrets: ["invented-webhook-secret"],
  });
  return { host, failNext: (failure) => server.failNext(failure) };
}

for (const flavor of ["gitea", "forgejo"] as const) {
  describeCodeHostConformance({
    name: `gitea adapter (${flavor})`,
    capabilities: GITEA_CAPABILITIES,
    create: () => subject(flavor),
    labelProvenance: true,
  });
}
