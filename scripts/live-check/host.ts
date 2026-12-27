/** Builds what the live check talks through: the worker's own wiring, over the gate. */
import { composeForges } from "../../src/cli/compose/forges.js";
import { composeSecrets } from "../../src/cli/compose/secrets.js";
import { parseConfig } from "../../src/config/parse.js";
import type { Clock, Logger } from "../../src/core/types.js";
import { GitHubApi } from "../../src/forge/github/api.js";
import {
  createGitHubAppTokens,
  githubApiHeaders,
  GITHUB_TOKEN_PERMISSIONS,
} from "../../src/forge/github/auth.js";
import { FetchTransport } from "../../src/forge/transport.js";
import type { CodeHost, RepoRef } from "../../src/forge/types.js";
import type { FetchGate } from "./fetchGate.js";
import type { Request } from "./safety.js";

const FORGE = "main";
/** Nothing is logged: the tool's one output is its table. */
const SILENT: Logger = { event: () => undefined, child: () => SILENT };

/** What the tool works with. */
export interface LiveHost {
  readonly repo: RepoRef;
  /** The adapter behind the write guard, composed as a worker composes it. It writes once the gate does. */
  readonly host: CodeHost;
  /** For what the adapter has no call for. */
  readonly api: GitHubApi;
}

/** `key` is a private key that was parsed already. */
export async function buildHost(
  { slug, appId }: Request,
  key: string,
  gate: FetchGate,
  clock: Clock,
): Promise<LiveHost> {
  const config = parseConfig({
    version: 1,
    forges: {
      [FORGE]: {
        kind: "github",
        auth: { type: "app", app_id: appId, private_key: "${env:APP_KEY}" },
        // Only names the request budget here: no event is judged by it.
        bot_id: String(appId),
        webhook: { enabled: false },
        // A forge needs one of the two. No poller is ever started.
        polling: { enabled: true },
      },
    },
    default_forge: FORGE,
    // The configuration needs an agent. None is ever started.
    agents: { none: { type: "cli", adapter: "none", auth: { mode: "subscription" } } },
    defaults: {
      trust: { maintainers: [{ id: "1", login: "nobody" }] },
      roles: { review: { agents: ["none"] }, fix: { agents: ["none"] } },
    },
    repos: { [slug]: { mode: "shadow" } },
  });
  const secrets = composeSecrets(config, {
    env: { APP_KEY: key },
    files: { readText: () => Promise.reject(new Error("no file is read here")) },
    now: () => clock.now(),
  });
  const { fetch } = gate;
  const forges = await composeForges(
    config,
    { secrets, fetch, clock, log: SILENT },
    ({ slug: asked }) => (gate.writing() && asked === slug ? "live" : "off"),
  );
  const tokens = createGitHubAppTokens({
    ...{ fetch, clock, issuer: String(appId), privateKey: key },
    // The set-up reports a check as a commit status. Hail itself writes none, so its tokens may not.
    permissions: { write: { ...GITHUB_TOKEN_PERMISSIONS.write, statuses: "write" } },
  });
  const transport = (use: "read" | "write"): FetchTransport =>
    new FetchTransport({
      baseUrl: "https://api.github.com",
      ...{ fetch, clock },
      tokens: tokens.forUse(use),
      defaultHeaders: githubApiHeaders(),
    });
  return {
    repo: { forgeId: FORGE, slug },
    host: forges.get(FORGE),
    api: new GitHubApi({
      ...{ transport: transport("write"), readTransport: transport("read") },
      now: () => clock.now(),
    }),
  };
}
