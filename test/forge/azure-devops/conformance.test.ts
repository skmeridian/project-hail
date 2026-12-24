import { PatTokenProvider } from "../../../src/forge/azure-devops/auth.js";
import {
  azureDevOpsCapabilities,
  createAzureDevOpsHost,
} from "../../../src/forge/azure-devops/host.js";
import { hostErrorFromResponse } from "../../../src/forge/azure-devops/rateLimit.js";
import { HostError } from "../../../src/forge/types.js";
import type {
  CodeHost,
  HttpRequest,
  HttpResponse,
  HttpTransport,
} from "../../../src/forge/types.js";
import { CONFORMANCE, describeCodeHostConformance } from "../conformance.js";
import type { ConformanceFailure, ConformanceSubject } from "../conformance.js";
import { ALICE, BOB, BOT, PROJECT_ID, REPO_PATH, StubTransport, listBody } from "./support.js";
import { wirePr, wireThread } from "./support.js";

/**
 * Runs the shared `CodeHost` conformance suite against the Azure DevOps
 * adapter over a stub transport that serves the conformance world in the
 * service's wire format.
 *
 * Two things in the suite do not fit this forge, and the subject adapts them
 * openly rather than bend the adapter:
 *
 * - The suite's repository slug has two segments; an Azure Repos slug has
 *   three. {@link suiteView} translates between the suite's slug and
 *   `NATIVE_SLUG` on the way in and out.
 * - The suite asks every host for a unified diff. Azure DevOps cannot serve
 *   one (the adapter answers `unsupported`, tested in `reads.test.ts`) and
 *   the host computes it with local git. Here the view answers from the file
 *   list, standing in for that host-side step.
 *
 * Writes are not kept by the stub, so the read-back tests are skipped; the
 * write paths are covered in `writes.test.ts`.
 */

const NATIVE_SLUG = "octo-org/widgets-project/widgets";
const SECRETS = { header: { name: "x-hail-hook-secret", value: "an-invented-header-secret" } };
const NOW = new Date("2026-03-01T12:00:00Z");

const notFound = (): { error: Error } => ({
  error: new HostError("not_found", "no such thing", 404),
});
const param = (path: string, name: string): string | null =>
  new URL(`https://stub.example${path}`).searchParams.get(name);

function comment(
  id: number,
  author: unknown,
  content: string,
  at: string,
): Record<string, unknown> {
  return { id, parentCommentId: 0, author, content, publishedDate: at, commentType: "text" };
}

function world(): StubTransport {
  const open = CONFORMANCE.open;
  const openPr = wirePr({
    pullRequestId: open.number,
    title: open.title,
    description: open.body,
    sourceRefName: `refs/heads/${open.headBranch}`,
    targetRefName: `refs/heads/${CONFORMANCE.defaultBranch}`,
    lastMergeSourceCommit: { commitId: open.headSha },
    labels: open.labels.map((name) => ({ name, active: true })),
  });
  const closedPr = wirePr({
    pullRequestId: CONFORMANCE.closed.number,
    status: "abandoned",
    title: CONFORMANCE.closed.title,
    createdBy: BOB,
    sourceRefName: `refs/heads/${CONFORMANCE.closed.headBranch}`,
    closedDate: "2026-03-01T11:00:00Z",
    labels: [],
  });
  const authors: Record<string, unknown> = { alice: ALICE, bob: BOB };
  const threads = [
    ...open.comments.map((c, i) =>
      wireThread(i + 1, {
        comments: [comment(1, authors[c.author], c.body, `2026-03-01T10:0${String(i + 1)}:00Z`)],
      }),
    ),
    ...open.threads.map((t, i) =>
      wireThread(i + 10, {
        status: t.resolved ? "fixed" : "active",
        threadContext: { filePath: `/${t.path}`, rightFileStart: { line: t.line, offset: 1 } },
        comments: [comment(1, authors[t.author], t.body, "2026-03-01T10:30:00Z")],
      }),
    ),
  ];
  const branches: Record<string, string> = {
    [`refs/heads/${CONFORMANCE.defaultBranch}`]: CONFORMANCE.baseSha,
    [`refs/heads/${open.headBranch}`]: open.headSha,
  };
  const prPath = `${REPO_PATH}/pull[rR]equests`;
  const one = (number: number, rest: string): RegExp =>
    new RegExp(`^${prPath}/${String(number)}${rest}\\?`, "u");

  return new StubTransport()
    .on("GET", one(open.number, ""), { json: openPr })
    .on("GET", one(CONFORMANCE.closed.number, ""), { json: closedPr })
    .on("GET", new RegExp(`^${prPath}/[0-9]+\\?`, "u"), notFound)
    .on("GET", new RegExp(`^${prPath}\\?`, "u"), (_request, path) => {
      const status = param(path, "searchCriteria.status");
      const source = param(path, "searchCriteria.sourceRefName");
      return listBody(
        [openPr, closedPr].filter(
          (pr) =>
            (status === "all" || pr["status"] === status) &&
            (source === null || pr["sourceRefName"] === source),
        ),
      );
    })
    .on(
      "GET",
      one(open.number, "/iterations"),
      listBody([{ id: 1, sourceRefCommit: { commitId: open.headSha } }]),
    )
    .on("GET", one(open.number, "/iterations/1/changes"), {
      json: {
        changeEntries: open.files.map((file) => ({
          changeType: file.status === "added" ? "add" : "edit",
          item: { path: `/${file.path}` },
        })),
        nextSkip: 0,
        nextTop: 0,
      },
    })
    .on("GET", one(open.number, "/threads"), listBody(threads))
    .on("GET", one(open.number, "/threads/[0-9]+/comments/[0-9]+"), (_request, path) => {
      const match = /threads\/([0-9]+)\/comments\/([0-9]+)/u.exec(path);
      const thread = threads.find((t) => t["id"] === Number(match?.[1]));
      const found = (thread?.["comments"] as { id: number }[] | undefined)?.find(
        (c) => c.id === Number(match?.[2]),
      );
      return found === undefined ? notFound() : { json: found };
    })
    .on("GET", new RegExp(`^${prPath}/[0-9]+/threads`, "u"), notFound)
    .on("GET", one(open.number, "/statuses"), listBody([]))
    .on(
      "GET",
      new RegExp(`^${REPO_PATH}/commits/${open.headSha}/statuses\\?`, "u"),
      listBody(
        open.checks.map((check) => ({
          state: check.status === "completed" ? "succeeded" : "pending",
          context: { name: check.name, genre: "" },
        })),
      ),
    )
    .on("GET", new RegExp(`^${REPO_PATH}/commits/[0-9a-f]+/statuses\\?`, "u"), listBody([]))
    .on("GET", /\/_apis\/policy\/evaluations\?/u, listBody([]))
    .on("GET", new RegExp(`^${REPO_PATH}/refs\\?`, "u"), (_request, path) => {
      const prefix = `refs/${param(path, "filter") ?? ""}`;
      return listBody(
        Object.entries(branches)
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, objectId]) => ({ name, objectId })),
      );
    })
    .on("GET", new RegExp(`^${REPO_PATH}\\?`, "u"), {
      json: {
        id: "4e900000-0000-4000-8000-000000000005",
        name: "widgets",
        defaultBranch: `refs/heads/${CONFORMANCE.defaultBranch}`,
        project: { id: PROJECT_ID, name: "widgets-project" },
      },
    });
}

/** Makes the next request fail the way the service would, using the adapter's own status mapping. */
class FailingTransport implements HttpTransport {
  next: ConformanceFailure | null = null;
  constructor(private readonly inner: HttpTransport) {}

  async request(request: HttpRequest): Promise<HttpResponse> {
    const failure = this.next;
    this.next = null;
    switch (failure) {
      case null:
        return this.inner.request(request);
      case "truncated": {
        const response = await this.inner.request(request);
        return { ...response, headers: { ...response.headers, "x-ms-continuationtoken": "more" } };
      }
      case "rate_limited":
        throw hostErrorFromResponse(429, { "retry-after": "30" }, NOW);
      case "transient":
        throw hostErrorFromResponse(503, {}, NOW);
      case "forbidden":
        throw hostErrorFromResponse(403, {}, NOW);
    }
  }
}

function swapSlug(value: unknown, from: string, to: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => swapSlug(entry, from, to));
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const entries = Object.entries(value).map(([key, entry]) => [
    key,
    key === "slug" && entry === from ? to : swapSlug(entry, from, to),
  ]);
  return Object.fromEntries(entries);
}

function translating<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const member: unknown = Reflect.get(obj, prop, receiver);
      if (typeof member === "function") {
        return (...args: unknown[]): unknown => {
          const native = args.map((arg) => swapSlug(arg, CONFORMANCE.slug, NATIVE_SLUG));
          const out: unknown = Reflect.apply(member, obj, native);
          return out instanceof Promise
            ? out.then((result) => swapSlug(result, NATIVE_SLUG, CONFORMANCE.slug))
            : swapSlug(out, NATIVE_SLUG, CONFORMANCE.slug);
        };
      }
      const plain = typeof member === "object" && member !== null && prop !== "capabilities";
      return plain ? translating(member) : member;
    },
  });
}

/** The host as the suite addresses it: the suite's slug, and a diff answered from the file list. */
function suiteView(host: CodeHost): CodeHost {
  const view = translating(host);
  return new Proxy(view, {
    get(obj, prop, receiver) {
      if (prop !== "prs") return Reflect.get(obj, prop, receiver) as unknown;
      const prs = view.prs;
      return new Proxy(prs, {
        get(inner, name, innerReceiver) {
          if (name !== "diff") return Reflect.get(inner, name, innerReceiver) as unknown;
          return async (pr: Parameters<CodeHost["prs"]["diff"]>[0]): Promise<string> =>
            (await prs.files(pr))
              .map((file) => `diff --git a/${file.path} b/${file.path}`)
              .join("\n");
        },
      });
    },
  });
}

function subject(): ConformanceSubject {
  const transport = new FailingTransport(world());
  const host = createAzureDevOpsHost(
    {
      forgeId: "ado",
      defaultForgeId: "main",
      instance: "https://ado.example",
      bot: BOT,
      webhook: { secrets: SECRETS },
    },
    {
      transport,
      tokens: new PatTokenProvider({ bot: "invented-bot-value" }),
      now: () => NOW,
      sleep: () => Promise.resolve(),
    },
  );
  return {
    host: suiteView(host),
    failNext: (failure) => {
      transport.next = failure;
    },
  };
}

describeCodeHostConformance({
  name: "Azure DevOps over a stub transport",
  capabilities: azureDevOpsCapabilities(SECRETS),
  create: subject,
  statefulWrites: false,
});
