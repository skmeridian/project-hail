import type { Logger } from "../core/types.js";
import { PROMETHEUS_CONTENT_TYPE, renderPrometheus } from "./prometheus.js";
import type { MetricsReader } from "./types.js";

/** The part of an inbound HTTP request the metrics endpoint looks at, in framework-free form. */
export interface MetricsRequest {
  readonly method: string;
  /** The URL path without the query string. */
  readonly path: string;
}

/** The response the host sends back. The body holds metric names, labels and numbers only. */
export interface MetricsResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What the handler is built from. */
export interface MetricsHandlerDeps {
  readonly reader: MetricsReader;
  /** Path served; defaults to `/metrics`. */
  readonly path?: string;
  /**
   * Runs before each scrape, typically to copy database-derived gauges into
   * the registry. When it rejects, the scrape is still answered from what the
   * registry holds, and the failure is logged without its message.
   */
  readonly refresh?: () => Promise<void>;
  readonly log?: Logger;
}

/** The `/metrics` endpoint as a function from request to response. */
export type MetricsHandler = (request: MetricsRequest) => Promise<MetricsResponse>;

function plain(status: number, body: string, extra: Record<string, string> = {}): MetricsResponse {
  return { status, headers: { "content-type": "text/plain; charset=utf-8", ...extra }, body };
}

/**
 * Builds the Prometheus scrape endpoint. It is a plain function, so a
 * `node:http` server, a container sidecar or a serverless function can all
 * serve it. It keeps no state between calls, never rejects, and answers
 * 200 for `GET` and `HEAD`, 404 for another path and 405 for another method.
 *
 * The endpoint carries no authentication of its own: expose it only on an
 * internal interface or behind the host's access control.
 */
export function createMetricsHandler(deps: MetricsHandlerDeps): MetricsHandler {
  const path = deps.path ?? "/metrics";
  return async (request) => {
    if (request.path !== path) return plain(404, "not found\n");
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return plain(405, "method not allowed\n", { allow: "GET, HEAD" });
    }
    if (deps.refresh !== undefined) {
      try {
        await deps.refresh();
      } catch (error) {
        deps.log?.event("metrics.refresh.failed", {
          error_type: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    try {
      const body = renderPrometheus(deps.reader.collect());
      return {
        status: 200,
        headers: { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" },
        body: method === "HEAD" ? "" : body,
      };
    } catch (error) {
      deps.log?.event("metrics.scrape.failed", {
        error_type: error instanceof Error ? error.name : typeof error,
      });
      return plain(500, "metrics unavailable\n");
    }
  };
}
