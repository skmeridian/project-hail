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
  /**
   * A shorter name when the path alone does not say which write it was.
   * Set for a GraphQL mutation and for `git-receive-pack`. Absent on every
   * other request, so a list recorded before this field existed compares equal.
   */
  readonly detail?: string;
}

/** How a remembered REST write ends. `drop` closes the socket after the host has applied it. */
export interface ReceiveControl {
  drop(): void;
}

/** The answer to a REST write. `undefined`: the server does not know it. */
export interface Received {
  readonly status: number;
  readonly body: unknown;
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
  /** The answer to a REST `GET`, by path without the API prefix. A string goes out as text, {@link NOT_THERE} as 404, anything else as JSON. Undefined: not known. */
  rest(path: string, accept: string, query: URLSearchParams): unknown;
  /** The `data` of a GraphQL query. Undefined: not known. */
  graphql(query: string, variables: Readonly<Record<string, unknown>>): unknown;
  /** The bare repository behind `/<owner>/<name>.git`. */
  readonly gitDir: string;
  /** The repository is private: git must send this password. Undefined: it is public. */
  readonly gitPassword?: string | undefined;
  /** How many requests of this hour's 5000 are left. Omitted: nearly all. */
  readonly requestsLeft?: number | undefined;
  /**
   * Answers a REST write and remembers it. Absent: the write is not known,
   * which is what the shadow tests rely on.
   */
  receive?(
    method: string,
    path: string,
    body: unknown,
    ctl: ReceiveControl,
  ): Received | undefined | Promise<Received | undefined>;
  /** When true, `git receive-pack` is served. Absent or false: a push is refused with 403. */
  readonly acceptPush?: boolean | undefined;
  /** Called when a `git receive-pack` process has exited, before its answer goes out. Absent on a read-only host. */
  onGitWrite?(): void;
}

/** The host knows the request, and the thing is not there. */
export const NOT_THERE = Symbol("not there");

const API = "/api/v3";

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  return request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
}

/** Git's smart HTTP protocol: the real `git upload-pack` or `git receive-pack` does the work. */
function gitHttp(
  service: "git-upload-pack" | "git-receive-pack",
  gitDir: string,
  advertise: boolean,
  input: Buffer,
  response: ServerResponse,
  done?: () => void,
) {
  const kind = advertise ? "advertisement" : "result";
  response.writeHead(200, { "content-type": `application/x-${service}-${kind}` });
  // The pkt-line length counts its own four digits. upload-pack is 30, receive-pack is 31.
  if (advertise) {
    const line = `# service=${service}\n`;
    response.write(`${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`);
  }
  const command = service === "git-upload-pack" ? "upload-pack" : "receive-pack";
  const git = spawn(
    "git",
    [command, "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), gitDir],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  git.stdin.on("error", () => undefined);
  git.stdin.end(input);
  if (done === undefined) {
    git.stdout.pipe(response);
    return;
  }
  // The answer waits, so that whoever pushed cannot go on before the host has acted on the push.
  const output: Buffer[] = [];
  git.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  git.on("close", () => {
    done();
    response.end(Buffer.concat(output));
  });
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
    const note = (write: boolean, detail?: string): void => {
      seen.push(
        detail === undefined
          ? { method, path: url.pathname, write }
          : { method, path: url.pathname, write, detail },
      );
    };
    const notKnown = (what: string): void => {
      unknown.push(what);
      json(404, { message: "Not Found" });
    };

    if (url.pathname.includes(".git/")) {
      const fetches = `${url.pathname}${url.search}`.includes("git-upload-pack");
      const pushing = !fetches;
      note(pushing, pushing ? `${method} ${url.pathname}${url.search}` : undefined);
      gitPasswords.push(passwordOf(request));
      if (world.gitPassword !== undefined && gitPasswords.at(-1) !== world.gitPassword) {
        response.writeHead(401, { "www-authenticate": "Basic" }).end();
        return;
      }
      if (fetches) gitHttp("git-upload-pack", world.gitDir, method === "GET", body, response);
      else if (world.acceptPush === true) {
        gitHttp("git-receive-pack", world.gitDir, method === "GET", body, response, () =>
          world.onGitWrite?.(),
        );
      } else json(403, { message: "a push reached the server" });
      return;
    }
    if (url.pathname === "/api/graphql") {
      const { query, variables } = JSON.parse(body.toString("utf8")) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      const mutation = /^\s*mutation\b/u.test(query);
      const field = /mutation\b[\s\S]*?\b([A-Za-z][A-Za-z0-9]*)\s*\(/u.exec(query)?.[1];
      note(mutation, mutation ? `graphql ${field ?? "mutation"}` : undefined);
      const data = world.graphql(query, variables ?? {});
      if (data === undefined) notKnown(`graphql ${query.replace(/\s+/gu, " ").slice(0, 200)}`);
      else json(200, { data });
      return;
    }
    const path = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : url.pathname;
    if (method !== "GET" && world.receive !== undefined) {
      note(true);
      let dropped = false;
      const ctl: ReceiveControl = {
        drop() {
          dropped = true;
          response.destroy();
        },
      };
      let parsed: unknown = body.toString("utf8");
      if (body.length > 0) {
        try {
          parsed = JSON.parse(body.toString("utf8")) as unknown;
        } catch {
          parsed = body.toString("utf8");
        }
      }
      const received = await world.receive(method, path, parsed, ctl);
      if (dropped) return;
      if (received === undefined) notKnown(`${method} ${path}`);
      else json(received.status, received.body);
      return;
    }
    note(method !== "GET");
    if (path === "/rate_limit") {
      const reset = Math.ceil(Date.now() / 1000) + 1800;
      json(200, {
        resources: { core: { limit: 5000, remaining: world.requestsLeft ?? 4990, reset } },
      });
      return;
    }
    const value =
      method === "GET"
        ? world.rest(path, request.headers.accept ?? "", url.searchParams)
        : undefined;
    if (value === undefined) notKnown(`${method} ${path}`);
    else if (value === NOT_THERE) json(404, { message: "Not Found" });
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
