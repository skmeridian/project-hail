import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";

/** What a scripted route answers: a response, or an error to throw as the transport would. */
export interface StubReply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  /** The answer of a `tailBytes` request whose beginning was dropped. */
  readonly truncated?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

type Responder = (request: HttpRequest, call: number) => StubReply | Error;

interface Route {
  readonly method: string;
  readonly match: (pathAndQuery: string, request: HttpRequest) => boolean;
  readonly respond: Responder;
  calls: number;
}

export const API = "https://api.forge.example";

/**
 * A scripted `HttpTransport`. Routes are matched in the order they were
 * added; a request that matches none fails the test, so an adapter can never
 * make a call a test did not expect.
 */
export class StubTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private readonly routes: Route[] = [];

  /** Scripts a REST route. `path` is matched against the path and query after the API base. */
  on(method: string, path: string | RegExp, reply: StubReply | Error | Responder): this {
    const respond: Responder = typeof reply === "function" ? reply : () => reply;
    const match = (target: string): boolean =>
      typeof path === "string" ? target === path : path.test(target);
    this.routes.push({ method, match, respond, calls: 0 });
    return this;
  }

  /** Scripts a GraphQL operation, matched by a fragment of its document. `reply` receives the variables. */
  onGraphql(
    fragment: string,
    reply: (variables: Readonly<Record<string, unknown>>, call: number) => StubReply | Error,
  ): this {
    const document = (
      request: HttpRequest,
    ): { query: string; variables: Record<string, unknown> } =>
      request.body as { query: string; variables: Record<string, unknown> };
    this.routes.push({
      method: "POST",
      match: (target, request) =>
        target === "/graphql" && document(request).query.includes(fragment),
      respond: (request, call) => reply(document(request).variables, call),
      calls: 0,
    });
    return this;
  }

  /** Path and query of every request so far, with the method in front. */
  get calls(): string[] {
    return this.requests.map((request) => `${request.method} ${pathOf(request)}`);
  }

  /** The requests that changed something. */
  get writes(): HttpRequest[] {
    return this.requests.filter(
      (request) =>
        request.method !== "GET" &&
        !(pathOf(request) === "/graphql" && /^\s*query\b/u.test(queryOf(request))),
    );
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const target = pathOf(request);
    const route = this.routes.find(
      (candidate) => candidate.method === request.method && candidate.match(target, request),
    );
    if (route === undefined) {
      return Promise.reject(new Error(`unscripted request: ${request.method} ${target}`));
    }
    route.calls += 1;
    const reply = route.respond(request, route.calls);
    if (reply instanceof Error) return Promise.reject(reply);
    const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
    return Promise.resolve({
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
      json: reply.json,
      text,
      notModified: false,
      ...(reply.truncated === undefined ? {} : { truncated: reply.truncated }),
    });
  }
}

function pathOf(request: HttpRequest): string {
  const url = request.url ?? request.path ?? "";
  return url.startsWith(API) ? url.slice(API.length) : url;
}

function queryOf(request: HttpRequest): string {
  const body = request.body;
  return typeof body === "object" && body !== null && "query" in body ? String(body.query) : "";
}

/** A GraphQL success reply. */
export function data(value: unknown): StubReply {
  return { json: { data: value } };
}
