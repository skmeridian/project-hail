import { createServer } from "node:http";

import type { MetricsHandler } from "./metricsHandler.js";

/** Where the scrape endpoint listens. Port 0 asks the operating system for a free port. */
export interface MetricsAddress {
  readonly host: string;
  readonly port: number;
}

/** A listening scrape endpoint. */
export interface MetricsServer {
  readonly port: number;
  /** Stops at once: a scrape that is cut off is simply scraped again. */
  close(): Promise<void>;
}

/** Opens a scrape endpoint. Rejects with the error of the operating system when it cannot listen. */
export type ListenMetrics = (
  handler: MetricsHandler,
  address: MetricsAddress,
) => Promise<MetricsServer>;

/** A scraper needs one connection. A few more allow for a second scraper and a person looking. */
const MAX_CONNECTIONS = 16;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Serves the metrics handler over `node:http`, on a listener of its own.
 *
 * Invariants: it never shares a port with the webhook server, so opening
 * webhooks to the network never opens the metrics; it reads no request body
 * and answers with nothing but what the handler returned; and it does not
 * keep a finished process alive.
 */
export const listenMetrics: ListenMetrics = (handler, { host, port }) =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      const query = url.indexOf("?");
      req.resume();
      void handler({
        method: req.method ?? "GET",
        path: query === -1 ? url : url.slice(0, query),
      }).then(
        ({ status, headers, body }) => {
          res.writeHead(status, headers).end(body);
        },
        () => {
          res.writeHead(500).end();
        },
      );
    });
    server.maxConnections = MAX_CONNECTIONS;
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.headersTimeout = REQUEST_TIMEOUT_MS;
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      // An error after this point concerns one connection; the next scrape opens another.
      server.on("error", () => undefined);
      server.unref();
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : port,
        close: () =>
          new Promise((closed) => {
            server.close(() => {
              closed();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
