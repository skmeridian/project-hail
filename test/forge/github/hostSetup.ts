import { createGitHubCodeHost } from "../../../src/forge/github/host.js";
import type { GitHubCodeHost, GitHubCodeHostOptions } from "../../../src/forge/github/host.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import type { TokenProvider } from "../../../src/forge/types.js";
import { API, StubTransport } from "./stubTransport.js";

/** A token provider handing out an invented value. */
export const tokens: TokenProvider = {
  token: () => Promise.resolve({ value: "invented-token-value", scheme: "bearer" }),
  invalidate: () => undefined,
};

/** A GitHub code host over a fresh stub transport, with write pacing off. */
export function setup(
  botAccount: "app" | "user" = "app",
  more: Partial<GitHubCodeHostOptions> = {},
): {
  transport: StubTransport;
  host: GitHubCodeHost;
} {
  const transport = new StubTransport();
  const host = createGitHubCodeHost({
    forgeId: "github",
    defaultForgeId: "github",
    transport,
    tokens,
    webhookSecrets: ["invented-webhook-secret"],
    apiUrl: API,
    webUrl: "https://forge.example",
    pacer: UNPACED,
    botAccount,
    ...more,
  });
  return { transport, host };
}
