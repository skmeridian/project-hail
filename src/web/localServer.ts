import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../core/types.js";
import type { SiteRequest, SiteResponse } from "./site.js";

export interface LocalSiteServerDeps {
  readonly handle: (request: SiteRequest) => Promise<SiteResponse>;
  /** The only origin it answers for. */
  readonly origin: string;
  readonly log: (event: string, fields?: Readonly<Record<string, string | number>>) => void;
  readonly clock: Clock;
}

export interface LocalSiteServer {
  listen(options: { readonly host: string; readonly port: number }): Promise<number>;
  close(graceMs: number): Promise<void>;
}

const MAX_CONNECTIONS = 128;

/**
 * Plain HTTP in front of the site handler. It reads no request body, because
 * no page sends one, and answers only for the host of its origin: a page of
 * another name that points at this computer gets nothing.
 */
export function createLocalSiteServer(deps: LocalSiteServerDeps): LocalSiteServer {
  const expectedHost = new URL(deps.origin).host;
  let draining = false;
  const server = createServer((req, res) => {
    void answer(req, res);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 30_000;
  server.maxConnections = MAX_CONNECTIONS;

  const resultOf = async (req: IncomingMessage): Promise<SiteResponse> => {
    if (req.headers.host?.toLowerCase() !== expectedHost)
      return { status: 421, headers: {}, body: "" };
    const { "transfer-encoding": encoding, "content-length": length = "0" } = req.headers;
    if (encoding !== undefined || length !== "0")
      return { status: 413, headers: { connection: "close" }, body: "" };
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers))
      if (typeof value === "string") headers[name] = value;
    const url = req.url ?? "/";
    const at = url.indexOf("?");
    // Always from the address, so that a header with this name counts for nothing.
    headers["query"] = at < 0 ? "" : url.slice(at + 1);
    return deps.handle({
      ...{ method: req.method ?? "GET", path: at < 0 ? url : url.slice(0, at), headers },
    });
  };

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const result = await resultOf(req).catch((): SiteResponse => {
      deps.log("site.request.failed");
      return { status: 500, headers: {}, body: "" };
    });
    if (res.destroyed) return;
    const body = Buffer.from(result.body);
    res.writeHead(result.status, {
      ...result.headers,
      "content-length": String(body.byteLength),
      ...(draining ? { connection: "close" } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  return {
    listen: ({ host, port }) =>
      new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          const address = server.address();
          const bound = typeof address === "object" && address !== null ? address.port : port;
          deps.log("site.started", { port: bound });
          resolve(bound);
        });
      }),
    close: (graceMs) =>
      new Promise((resolve) => {
        draining = true;
        const force = deps.clock.setTimer(() => {
          server.closeAllConnections();
        }, graceMs);
        server.close(() => {
          force.cancel();
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
