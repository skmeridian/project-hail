import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

/** One request as it reached the server. */
export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  /** True for anything that would change the code host: a REST write, a GraphQL mutation, a git push. */
  readonly write: boolean;
}

/** A code host over real HTTP on the loopback interface, with real git behind its clone URL. */
export interface FakeGitHub {
  /** The API base, as `forges.<id>.base_url` takes it. */
  readonly apiUrl: string;
  readonly seen: SeenRequest[];
  /** Requests nothing answers. A test that meets one must teach the server, not guess. */
  readonly unknown: string[];
  /**
   * Leaves the first request that arrives while `when` holds without an
   * answer, and resolves then: the process that sent it is stuck mid-step.
   */
  holdWhen(when: () => Promise<boolean>): Promise<void>;
  close(): Promise<void>;
}

/** What the server answers, read on every request so a test can change the world between runs. */
export interface FakeGitHubWorld {
  /** JSON for a REST `GET`, by path without the API prefix and query. Undefined: not known. */
  rest(path: string, query: URLSearchParams): unknown;
  /** The `data` of a GraphQL query. Undefined: not known. */
  graphql(query: string, variables: Readonly<Record<string, unknown>>): unknown;
  /** The bare repository behind `/<owner>/<name>.git`. */
  readonly gitDir: string;
}

const API = "/api/v3";

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  return request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
}

/** Git's smart HTTP protocol for reads: the real `git upload-pack` does the work. */
function uploadPack(gitDir: string, advertise: boolean, input: Buffer, response: ServerResponse) {
  const kind = advertise ? "advertisement" : "result";
  response.writeHead(200, { "content-type": `application/x-git-upload-pack-${kind}` });
  if (advertise) response.write("001e# service=git-upload-pack\n0000");
  const args = [
    "upload-pack",
    "--stateless-rpc",
    ...(advertise ? ["--advertise-refs"] : []),
    gitDir,
  ];
  const git = spawn("git", args, { stdio: ["pipe", "pipe", "ignore"] });
  git.stdin.on("error", () => undefined);
  git.stdin.end(input);
  git.stdout.pipe(response);
}

/** Starts the server on a free port. */
export async function startFakeGitHub(world: FakeGitHubWorld): Promise<FakeGitHub> {
  const seen: SeenRequest[] = [];
  const unknown: string[] = [];
  let held: { readonly when: () => Promise<boolean>; readonly arrived: () => void } | null = null;

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    const body = await bodyOf(request);
    const json = (status: number, value: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const note = (write: boolean): void => {
      seen.push({ method, path: url.pathname, write });
    };
    const notKnown = (what: string): void => {
      unknown.push(what);
      json(404, { message: "Not Found" });
    };

    const hold = held;
    if (hold !== null && (await hold.when())) {
      note(false);
      held = null;
      hold.arrived();
      return; // never answered: the socket ends with the process that opened it
    }
    if (url.pathname.includes(".git/")) {
      const fetches = `${url.pathname}${url.search}`.includes("git-upload-pack");
      note(!fetches);
      if (fetches) uploadPack(world.gitDir, method === "GET", body, response);
      else json(403, { message: "a push reached the server" });
      return;
    }
    if (url.pathname === "/api/graphql") {
      const { query, variables } = JSON.parse(body.toString("utf8")) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      note(/^\s*mutation\b/u.test(query));
      const data = world.graphql(query, variables ?? {});
      if (data === undefined) notKnown(`graphql ${query.replace(/\s+/gu, " ").slice(0, 200)}`);
      else json(200, { data });
      return;
    }
    note(method !== "GET");
    const path = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : url.pathname;
    const value = method === "GET" ? world.rest(path, url.searchParams) : undefined;
    if (value === undefined) notKnown(`${method} ${path}`);
    else json(200, value);
  };

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      unknown.push(`server error: ${String(error)}`);
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${String(port)}${API}`,
    seen,
    unknown,
    holdWhen: (when) =>
      new Promise((arrived) => {
        held = { when, arrived };
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
