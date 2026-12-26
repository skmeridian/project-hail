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
  /** The password of each git request, in order; undefined for an anonymous one. */
  readonly gitPasswords: (string | undefined)[];
  close(): Promise<void>;
}

/** What the server answers, read on every request so a test can change the world between runs. */
export interface FakeGitHubWorld {
  /** The answer to a REST `GET`, by path without the API prefix and query. A string goes out as text, anything else as JSON. Undefined: not known. */
  rest(path: string, accept: string): unknown;
  /** The `data` of a GraphQL query. Undefined: not known. */
  graphql(query: string, variables: Readonly<Record<string, unknown>>): unknown;
  /** The bare repository behind `/<owner>/<name>.git`. */
  readonly gitDir: string;
  /** The repository is private: git must send this password. Undefined: it is public. */
  readonly gitPassword?: string | undefined;
  /** How many requests of this hour's 5000 are left. Omitted: nearly all. */
  readonly requestsLeft?: number | undefined;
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

/** The password of a Basic `authorization` header. */
function passwordOf(request: IncomingMessage): string | undefined {
  const [, encoded] = /^Basic (.+)$/u.exec(request.headers.authorization ?? "") ?? [];
  if (encoded === undefined) return undefined;
  return Buffer.from(encoded, "base64").toString("utf8").split(":").slice(1).join(":");
}

/** Starts the server on a free port. */
export async function startFakeGitHub(world: FakeGitHubWorld): Promise<FakeGitHub> {
  const seen: SeenRequest[] = [];
  const unknown: string[] = [];
  const gitPasswords: (string | undefined)[] = [];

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

    if (url.pathname.includes(".git/")) {
      const fetches = `${url.pathname}${url.search}`.includes("git-upload-pack");
      note(!fetches);
      gitPasswords.push(passwordOf(request));
      if (world.gitPassword !== undefined && gitPasswords.at(-1) !== world.gitPassword) {
        response.writeHead(401, { "www-authenticate": "Basic" }).end();
        return;
      }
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
    if (path === "/rate_limit") {
      const reset = Math.ceil(Date.now() / 1000) + 1800;
      json(200, {
        resources: { core: { limit: 5000, remaining: world.requestsLeft ?? 4990, reset } },
      });
      return;
    }
    const value = method === "GET" ? world.rest(path, request.headers.accept ?? "") : undefined;
    if (value === undefined) notKnown(`${method} ${path}`);
    else if (typeof value === "string") response.writeHead(200).end(value);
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
    gitPasswords,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
