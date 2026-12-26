import { z } from "zod";

import type { JobKind } from "../../core/types.js";
import { HostError, repoKeyFor, threadKeyFor } from "../types.js";
import type { NormalisedEvent, NormalisedPayload, RepoRef } from "../types.js";
import type { WebhookHeaders, WebhookSource } from "../types.js";
import { actorOf, commentIdOf } from "./mappers.js";
import type { AdoLoginSource } from "./mappers.js";
import { branchOfRef, formatAdoSlug } from "./slug.js";
import { decode, identitySchema } from "./wire.js";
import type { WireIdentity } from "./wire.js";
import { assertWebhookSecrets, verifyAdoWebhook } from "./webhookAuth.js";
import type { AdoWebhookSecrets } from "./webhookAuth.js";
import { ownValue } from "../../util/ownValue.js";

/** Configuration of the Azure DevOps service-hook source for one forge instance. */
export interface AdoWebhookConfig {
  readonly forgeId: string;
  /** The installation's default forge; decides whether keys and delivery ids carry the forge id. */
  readonly defaultForgeId: string;
  readonly secrets: AdoWebhookSecrets;
  readonly loginSource: AdoLoginSource;
  /**
   * The organization (or, on a server, the collection) every event belongs
   * to. When omitted it is read from the event's container URL.
   */
  readonly organization?: string;
  /**
   * Name of an optional header a subscription can add to say which kind of
   * pull request update it was filtered to. See {@link NOTIFICATION_HINTS}.
   */
  readonly hintHeader?: string;
}

/** Default name of the notification hint header. */
export const DEFAULT_HINT_HEADER = "x-hail-notification-type";

/**
 * Values of the hint header and the job kind each selects for an update of an
 * open pull request. The service's "pull request updated" payload does not
 * say what changed; its subscription filter does, and a subscription can add
 * a fixed header. Without the header every update of an open pull request is
 * `pr.synchronize`, which is safe because handlers re-read everything.
 */
export const NOTIFICATION_HINTS: Readonly<Record<string, JobKind>> = {
  push: "pr.synchronize",
  vote: "review",
  reviewers: "pr.edited",
  status: "pr.edited",
};

const repositorySchema = z.object({
  name: z.string(),
  project: z.object({ name: z.string() }),
});

const containerSchema = z.object({ baseUrl: z.string().nullish() }).nullish();

const envelopeSchema = z.object({
  id: z.string().min(1),
  eventType: z.string().min(1),
  resource: z.unknown(),
  resourceContainers: z.object({ account: containerSchema, collection: containerSchema }).nullish(),
});

const prResourceSchema = z.object({
  pullRequestId: z.number().int().positive(),
  status: z.string().nullish(),
  mergeStatus: z.string().nullish(),
  sourceRefName: z.string().nullish(),
  targetRefName: z.string().nullish(),
  lastMergeSourceCommit: z.object({ commitId: z.string() }).nullish(),
  createdBy: identitySchema.nullish(),
  repository: repositorySchema,
});
type PrResource = z.infer<typeof prResourceSchema>;

const commentResourceSchema = z.object({
  comment: z.object({
    id: z.number(),
    content: z.string().nullish(),
    author: identitySchema.nullish(),
    publishedDate: z.string().nullish(),
    lastUpdatedDate: z.string().nullish(),
    _links: z
      .object({
        threads: z.object({ href: z.string().nullish() }).nullish(),
        self: z.object({ href: z.string().nullish() }).nullish(),
      })
      .nullish(),
  }),
  pullRequest: prResourceSchema,
});

const pushResourceSchema = z.object({
  refUpdates: z.array(z.object({ name: z.string(), newObjectId: z.string().nullish() })),
  pushedBy: identitySchema.nullish(),
  repository: repositorySchema,
});

const buildResourceSchema = z.object({
  id: z.number(),
  result: z.string().nullish(),
  sourceBranch: z.string().nullish(),
  sourceVersion: z.string().nullish(),
  definition: z.object({ name: z.string().nullish() }).nullish(),
  project: z.object({ name: z.string().nullish() }).nullish(),
  repository: z.object({ name: z.string().nullish(), type: z.string().nullish() }).nullish(),
});

/**
 * Service-hook authentication and normalisation for Azure DevOps.
 *
 * `verify` looks only at headers and never at the body, and `parse` assumes
 * `verify` already returned true. The payload is a hint: only identifiers and
 * small untrusted text fields are kept, and handlers re-read every fact.
 */
export class AdoWebhookSource implements WebhookSource {
  private readonly hintHeader: string;

  constructor(private readonly config: AdoWebhookConfig) {
    assertWebhookSecrets(config.secrets);
    this.hintHeader = (config.hintHeader ?? DEFAULT_HINT_HEADER).toLowerCase();
  }

  verify(_rawBody: Uint8Array, headers: WebhookHeaders): boolean {
    return verifyAdoWebhook(this.config.secrets, headers);
  }

  parse(rawBody: Uint8Array, headers: WebhookHeaders): NormalisedEvent | null {
    const envelope = decode(envelopeSchema, parseJson(rawBody), "service hook event");
    const organization = this.organizationOf(envelope.resourceContainers);
    const base = { id: envelope.id, eventType: envelope.eventType, organization };
    switch (envelope.eventType) {
      case "git.pullrequest.created":
        return this.prEvent(base, decodePr(envelope.resource), "pr.opened", "created");
      case "git.pullrequest.updated":
        return this.prUpdated(base, decodePr(envelope.resource), headers[this.hintHeader]);
      case "git.pullrequest.merged":
        return this.prMergeAttempted(base, decodePr(envelope.resource));
      case "ms.vss-code.git-pullrequest-comment-event":
        return this.commented(base, envelope.resource);
      case "git.push":
        return this.pushed(base, envelope.resource);
      case "build.complete":
        return this.buildCompleted(base, envelope.resource);
      default:
        return null;
    }
  }

  private organizationOf(containers: z.infer<typeof envelopeSchema>["resourceContainers"]): string {
    if (this.config.organization !== undefined) return this.config.organization;
    const url = containers?.account?.baseUrl ?? containers?.collection?.baseUrl ?? "";
    const organization = organizationFromBaseUrl(url);
    if (organization === null) {
      throw new HostError("validation", "the service hook event does not name its organization");
    }
    return organization;
  }

  private repoRef(organization: string, repository: z.infer<typeof repositorySchema>): RepoRef {
    return {
      forgeId: this.config.forgeId,
      slug: formatAdoSlug({
        organization,
        project: repository.project.name,
        repository: repository.name,
      }),
    };
  }

  private deliveryId(eventId: string): string {
    return this.config.forgeId === this.config.defaultForgeId
      ? eventId
      : `${this.config.forgeId}:${eventId}`;
  }

  private prPayload(pr: PrResource): NormalisedPayload {
    return {
      pr: pr.pullRequestId,
      ...(pr.lastMergeSourceCommit == null ? {} : { headSha: pr.lastMergeSourceCommit.commitId }),
      ...(pr.sourceRefName == null ? {} : { headBranch: branchOfRef(pr.sourceRefName) }),
      ...(pr.targetRefName == null ? {} : { baseBranch: branchOfRef(pr.targetRefName) }),
    };
  }

  private prEvent(
    base: EventBase,
    pr: PrResource,
    kind: JobKind,
    action: string,
    extra: NormalisedPayload = {},
    discriminator?: string,
  ): NormalisedEvent {
    const repo = this.repoRef(base.organization, pr.repository);
    const threadKey = threadKeyFor({ repo, number: pr.pullRequestId }, this.config.defaultForgeId);
    const author = kind === "pr.opened" && pr.createdBy != null ? this.authorOf(pr.createdBy) : {};
    return {
      deliveryId: this.deliveryId(base.id),
      event: base.eventType,
      action,
      kind,
      repo,
      threadKey,
      concurrencyKey: threadKey,
      dedupeKey:
        discriminator === undefined
          ? `${threadKey}:${kind}`
          : `${threadKey}:${kind}:${discriminator}`,
      payload: { ...this.prPayload(pr), ...author, ...extra },
    };
  }

  private prUpdated(base: EventBase, pr: PrResource, hint: string | undefined): NormalisedEvent {
    // A closed state is a fact of the payload; no hint can turn it into something else.
    if (pr.status === "completed") {
      return this.prEvent(base, pr, "pr.closed", "completed", { merged: true });
    }
    if (pr.status === "abandoned") {
      return this.prEvent(base, pr, "pr.closed", "abandoned", { merged: false });
    }
    const hinted =
      hint === undefined ? undefined : ownValue(NOTIFICATION_HINTS, hint.trim().toLowerCase());
    const kind = hinted ?? "pr.synchronize";
    const action = hinted === undefined ? "updated" : (hint ?? "updated").trim().toLowerCase();
    // A vote is a discrete event; every other update describes the current state, so the newest wins.
    return this.prEvent(base, pr, kind, action, {}, kind === "review" ? base.id : undefined);
  }

  private prMergeAttempted(base: EventBase, pr: PrResource): NormalisedEvent | null {
    // Only a completed merge changes what Hail does; a failed attempt is read back by the gate.
    if (pr.status !== "completed") return null;
    return this.prEvent(base, pr, "pr.closed", "completed", { merged: true });
  }

  private commented(base: EventBase, resource: unknown): NormalisedEvent {
    const { comment, pullRequest } = decode(commentResourceSchema, resource, "comment event");
    const threadId = threadIdFromHref(
      comment._links?.threads?.href ?? comment._links?.self?.href ?? "",
    );
    const commentId = threadId === null ? undefined : commentIdOf(threadId, comment.id);
    // The comment's update time (its publication time when the service states
    // none): the same fields the thread API reports, so a polled copy has the
    // same version.
    const editVersion = comment.lastUpdatedDate ?? comment.publishedDate;
    return this.prEvent(
      base,
      pullRequest,
      "comment",
      "created",
      {
        ...(commentId === undefined ? {} : { commentId }),
        ...(editVersion == null || editVersion === "" ? {} : { editVersion }),
        ...this.authorOf(comment.author),
        body: comment.content ?? "",
      },
      commentId ?? base.id,
    );
  }

  private pushed(base: EventBase, resource: unknown): NormalisedEvent | null {
    const push = decode(pushResourceSchema, resource, "push event");
    const update = push.refUpdates.find((u) => u.name.startsWith("refs/heads/"));
    if (update === undefined) return null;
    const repo = this.repoRef(base.organization, push.repository);
    const repoKey = repoKeyFor(repo, this.config.defaultForgeId);
    return {
      deliveryId: this.deliveryId(base.id),
      event: base.eventType,
      action: null,
      kind: "push",
      repo,
      threadKey: null,
      concurrencyKey: repoKey,
      dedupeKey: `${repoKey}:push:${update.name}`,
      payload: {
        ref: update.name,
        ...(update.newObjectId == null ? {} : { sha: update.newObjectId }),
        ...this.authorOf(push.pushedBy),
      },
    };
  }

  /** The login and the stable account id of one identity, as the `author` and `authorId` hints. */
  private authorOf(identity: WireIdentity | null | undefined): {
    author: string;
    authorId?: string;
  } {
    const actor = actorOf(identity, this.config.loginSource);
    return { author: actor.login, ...(actor.id === undefined ? {} : { authorId: actor.id }) };
  }

  private buildCompleted(base: EventBase, resource: unknown): NormalisedEvent | null {
    const build = decode(buildResourceSchema, resource, "build event");
    const project = build.project?.name ?? "";
    const repository = build.repository?.name ?? "";
    // Only builds of an Azure Repos Git repository can be tied to a repository Hail knows.
    if (build.repository?.type !== "TfsGit" || project === "" || repository === "") return null;
    const repo: RepoRef = {
      forgeId: this.config.forgeId,
      slug: formatAdoSlug({ organization: base.organization, project, repository }),
    };
    const repoKey = repoKeyFor(repo, this.config.defaultForgeId);
    const number = prNumberFromRef(build.sourceBranch ?? "");
    const threadKey =
      number === null ? null : threadKeyFor({ repo, number }, this.config.defaultForgeId);
    const concurrencyKey = threadKey ?? repoKey;
    return {
      deliveryId: this.deliveryId(base.id),
      event: base.eventType,
      action: "completed",
      kind: "workflow_run",
      repo,
      threadKey,
      concurrencyKey,
      dedupeKey: `${concurrencyKey}:workflow_run:${String(build.id)}`,
      payload: {
        ...(number === null ? {} : { pr: number }),
        ...(build.sourceBranch == null ? {} : { ref: build.sourceBranch }),
        ...(build.sourceVersion == null ? {} : { sha: build.sourceVersion }),
        ...(build.definition?.name == null ? {} : { checkName: build.definition.name }),
        ...(build.result == null ? {} : { conclusion: build.result }),
      },
    };
  }
}

interface EventBase {
  readonly id: string;
  readonly eventType: string;
  readonly organization: string;
}

function decodePr(resource: unknown): PrResource {
  return decode(prResourceSchema, resource, "pull request event");
}

function parseJson(rawBody: Uint8Array): unknown {
  try {
    // `fatal` rejects bytes that are not UTF-8 instead of replacing them.
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody)) as unknown;
  } catch {
    throw new HostError("validation", "the service hook body is not UTF-8 JSON");
  }
}

/**
 * The organization named by a container base URL: the first path segment
 * (`https://host/{organization}/`), or the first host label of the legacy
 * `{organization}.visualstudio.com` form. Null when neither is present.
 */
export function organizationFromBaseUrl(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const segments = url.pathname.split("/").filter((part) => part !== "");
  const last = segments.at(-1);
  if (last !== undefined) {
    try {
      return decodeURIComponent(last);
    } catch {
      return null;
    }
  }
  const host = url.hostname.toLowerCase();
  const suffix = ".visualstudio.com";
  if (host.endsWith(suffix) && host.length > suffix.length) return host.slice(0, -suffix.length);
  return null;
}

/** The thread id in a `.../threads/{id}` link, or null. */
export function threadIdFromHref(href: string): number | null {
  const match = /\/threads\/([1-9][0-9]*)(?:\/|$)/u.exec(href);
  return match === null ? null : Number(match[1]);
}

/** The pull request number in a `refs/pull/{n}/merge` ref, or null. */
export function prNumberFromRef(ref: string): number | null {
  const match = /^refs\/pull\/([1-9][0-9]*)\/merge$/u.exec(ref);
  return match === null ? null : Number(match[1]);
}
