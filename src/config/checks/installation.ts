import type { z } from "zod";
import { tryParseDuration } from "../../util/duration.js";
import type { IssueList } from "../issues.js";
import { parseSecretRef } from "../schema/primitives.js";
import type { root } from "../schema/root.js";

const HOUR_MS = 60 * 60_000;

type Root = z.output<typeof root>;

/** Which forge kinds accept which way of proving identity. */
const AUTH_BY_KIND: Readonly<Record<string, readonly string[]>> = {
  github: ["app", "token"],
  gitlab: ["token"],
  "azure-devops": ["token", "service-principal"],
  bitbucket: ["token"],
  gitea: ["token"],
};

/**
 * Settles the default forge: the named one, or the only one. With several
 * forges and none named there is no safe guess, because the choice decides
 * which thread keys carry a suffix.
 *
 * @returns the forge id, or null after recording the problem.
 */
export function settleDefaultForge(config: Root, issues: IssueList): string | null {
  const ids = Object.keys(config.forges);
  if (config.default_forge !== undefined) {
    if (ids.includes(config.default_forge)) return config.default_forge;
    issues.add(["default_forge"], "names a forge that is not configured under forges");
    return null;
  }
  const only = ids.length === 1 ? ids[0] : undefined;
  if (only !== undefined) return only;
  issues.add(["default_forge"], "is required when more than one forge is configured");
  return null;
}

/** Names of request headers that carry a credential: `authorization`, `x-api-key`, `private-token` and their like. */
const CREDENTIAL_HEADER = /auth|token|secret|passw|credential|cookie|key/iu;

/** A credential for a telemetry receiver is a secret like any other: it is written as a reference, never as text. */
function addLiteralHeaderIssues({ observability }: Root, issues: IssueList): void {
  const { logs, metrics, traces } = observability;
  const places: { at: PropertyKey[]; headers: Readonly<Record<string, string>> }[] = [
    { at: ["traces"], headers: traces.headers },
  ];
  if (metrics.exporter === "otlp") places.push({ at: ["metrics"], headers: metrics.headers });
  logs.sinks.forEach((sink, index) => {
    if (sink.type === "otlp") places.push({ at: ["logs", "sinks", index], headers: sink.headers });
  });
  for (const { at, headers } of places) {
    for (const [name, value] of Object.entries(headers)) {
      if (CREDENTIAL_HEADER.test(name) && parseSecretRef(value) === null) {
        issues.add(
          ["observability", ...at, "headers", name],
          "carries a credential, so it must be a secret reference such as ${secret:NAME}",
        );
      }
    }
  }
}

/** Rules that span several settings of the installation-wide sections. Pure; it only records problems. */
export function checkInstallation(config: Root, issues: IssueList): void {
  for (const [forgeId, forge] of Object.entries(config.forges)) {
    const at = ["forges", forgeId];
    if (!(AUTH_BY_KIND[forge.kind] ?? []).includes(forge.auth.type)) {
      issues.add([...at, "auth", "type"], `is not available for a forge of kind ${forge.kind}`);
    }
    if (forge.allow_ci_reruns && forge.kind !== "github") {
      issues.add([...at, "allow_ci_reruns"], "is available for a forge of kind github only");
    }
    if (forge.webhook.enabled && forge.webhook.secret === undefined) {
      issues.add(
        [...at, "webhook", "secret"],
        "is required while webhooks are enabled; set it, or set webhook.enabled to false and use polling",
      );
    }
    if (forge.webhook.previous_secret !== undefined && forge.webhook.secret === undefined) {
      issues.add([...at, "webhook", "previous_secret"], "needs webhook.secret, the current one");
    }
    if (!forge.webhook.enabled && !forge.polling.enabled) {
      issues.add(at, "has neither webhooks nor polling enabled, so no event would ever arrive");
    }
  }

  const { azure, google, aws } = config.secrets.providers;
  const needs = (provider: string, key: string, present: boolean, when: string): void => {
    if (!present) issues.add(["secrets", "providers", provider, key], `is required ${when}`);
  };
  if (azure?.identity === "client-credentials") {
    for (const key of ["tenant_id", "client_id", "client_secret"] as const) {
      needs("azure", key, azure[key] !== undefined, "for client-credentials");
    }
  }
  if (google?.identity === "service-account") {
    for (const key of ["client_email", "private_key"] as const) {
      needs("google", key, google[key] !== undefined, "for a service account");
    }
  }
  if (
    aws !== undefined &&
    (aws.access_key_id === undefined) !== (aws.secret_access_key === undefined)
  ) {
    issues.add(
      ["secrets", "providers", "aws"],
      "must set access_key_id and secret_access_key together",
    );
  }
  if (config.observability.traces.enabled && config.observability.traces.endpoint === undefined) {
    issues.add(["observability", "traces", "endpoint"], "is required while traces are enabled");
  }
  addLiteralHeaderIssues(config, issues);
  const listed = new Set(Object.keys(config.repos).map((slug) => slug.toLowerCase()));
  (config.routing.owned_repos ?? []).forEach((slug, index) => {
    if (!listed.has(slug.toLowerCase())) {
      issues.add(
        ["routing", "owned_repos", index],
        "names a repository that is not listed under repos",
      );
    }
  });

  const agentIds = new Set(Object.keys(config.agents));
  for (const [agentId, agent] of Object.entries(config.agents)) {
    const at = ["agents", agentId];
    if (agent.type === "cli" && agent.account !== undefined) {
      if (agent.auth.mode !== "subscription") {
        issues.add([...at, "account"], "is only meaningful with auth.mode subscription");
      }
      if (!Object.hasOwn(config.accounts, agent.account)) {
        issues.add([...at, "account"], "names an account that is not configured under accounts");
      }
    }
    if (agent.auth.mode === "subscription") {
      if (agent.type === "direct") {
        issues.add(
          [...at, "auth", "mode"],
          "subscription is a CLI's signed-in session; a direct agent uses api-key",
        );
      }
      if (agent.auth.api_key_env !== undefined) {
        issues.add(
          [...at, "auth", "api_key_env"],
          "cannot be combined with subscription mode, which strips API-key variables",
        );
      }
    }
    if (
      agent.type === "direct" &&
      agent.api === "openai-compatible" &&
      agent.base_url === undefined
    ) {
      issues.add([...at, "base_url"], "is required for an openai-compatible agent");
    }
  }

  config.budgets.limits.forEach((limit, index) => {
    const at = ["budgets", "limits", index];
    if ((limit.window === "rolling") !== (limit.hours !== undefined)) {
      issues.add(
        [...at, "hours"],
        "is required for a rolling window and not allowed for any other",
      );
    }
    if ((limit.unit === "wall_clock") !== (typeof limit.limit === "string")) {
      issues.add(
        [...at, "limit"],
        "must be a duration for wall_clock and a number for every other unit",
      );
    }
    if ((limit.scope === "run") !== (limit.window === "per_run")) {
      issues.add([...at, "window"], "per_run goes with scope run, and scope run with per_run");
    }
    if (limit.window === "per_pr" && limit.scope !== "thread") {
      issues.add([...at, "window"], "per_pr goes with scope thread");
    }
    if (limit.unit === "rounds" && limit.scope !== "thread") {
      issues.add(
        [...at, "unit"],
        "rounds are counted per pull request, so the scope must be thread",
      );
    }
    if (limit.id !== undefined) {
      if (limit.scope === "runner" && !agentIds.has(limit.id)) {
        issues.add([...at, "id"], "names an agent that is not configured under agents");
      } else if (limit.scope === "repo" && !Object.hasOwn(config.repos, limit.id)) {
        issues.add([...at, "id"], "names a repository that is not listed under repos");
      } else if (limit.scope !== "runner" && limit.scope !== "repo") {
        issues.add([...at, "id"], "is only meaningful for scope repo or runner");
      }
    }
  });

  const usageHours = (tryParseDuration(config.retention.usage) ?? 0) / HOUR_MS;
  config.budgets.limits.forEach(({ window, hours = 0 }, index) => {
    const needed = { per_run: 0, per_pr: 0, per_day: 24, per_month: 31 * 24, rolling: hours };
    if (needed[window] <= usageHours) return;
    issues.add(
      ["retention", "usage"],
      `must not be shorter than the window of budgets.limits[${String(index)}], or that budget would forget what was used`,
    );
  });

  for (const key of ["provider", "run", "thread", "repo", "runner", "global"] as const) {
    config.exhaustion[key].forEach((action, index) => {
      if (typeof action !== "object" || !("failover" in action)) return;
      action.failover.forEach((agentId, position) => {
        if (!agentIds.has(agentId)) {
          issues.add(
            ["exhaustion", key, index, "failover", position],
            "names an agent that is not configured under agents",
          );
        }
      });
    });
  }

  const before = (a: string, b: string): boolean =>
    (tryParseDuration(a) ?? 0) < (tryParseDuration(b) ?? 0);
  if (!before(config.jobs.heartbeat, config.jobs.lease)) {
    issues.add(
      ["jobs", "heartbeat"],
      "must be shorter than jobs.lease, or every job would be reaped",
    );
  }
  if (before(config.jobs.backoff_max, config.jobs.backoff_base)) {
    issues.add(["jobs", "backoff_max"], "must not be shorter than jobs.backoff_base");
  }
  if (before(config.exhaustion.reprobe.max_interval, config.exhaustion.reprobe.interval)) {
    issues.add(
      ["exhaustion", "reprobe", "max_interval"],
      "must not be shorter than reprobe.interval",
    );
  }
}
