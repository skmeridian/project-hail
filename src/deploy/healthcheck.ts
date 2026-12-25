/**
 * Container health check logic.
 *
 * A container image serves several roles (ingest, worker, one-shot job), and
 * only ingest listens on a port. The check therefore probes an HTTP endpoint
 * only when one is named in the environment; otherwise it succeeds, which
 * proves no more than that the runtime starts. It reads no local file:
 * health is never derived from disk state.
 */
import { request } from "node:http";

/** Name of the setting that holds the URL to probe (for example the ingest `/health` endpoint). */
export const HEALTHCHECK_URL_ENV = "HAIL_HEALTHCHECK_URL";

/** Default total time allowed for the probe, from request to end of answer, in milliseconds. */
export const HEALTHCHECK_TIMEOUT_MS = 3000;

/**
 * IO boundary: performs one HTTP GET and resolves with the status code.
 *
 * Invariant: `timeoutMs` is a total deadline for the whole exchange. An
 * implementation must settle within it even when the peer keeps the
 * connection busy.
 */
export interface HealthProbe {
  get(url: URL, timeoutMs: number): Promise<number>;
}

/**
 * Result of a health check.
 *
 * Invariant: `detail` names settings and status codes only; it never contains
 * an environment value, so a URL with embedded credentials cannot leak into
 * container logs.
 */
export interface HealthResult {
  readonly healthy: boolean;
  readonly detail: string;
}

/**
 * Decides container health.
 *
 * Invariants:
 * - Fails closed: an unparseable URL, a non-HTTP scheme, a probe error or a
 *   status outside 200-299 is unhealthy.
 * - With no URL configured the result is healthy and says that nothing was
 *   probed, so a worker or job container is not reported as broken for having
 *   no listener.
 */
export async function runHealthcheck(
  env: Readonly<Record<string, string | undefined>>,
  probe: HealthProbe,
  timeoutMs: number = HEALTHCHECK_TIMEOUT_MS,
): Promise<HealthResult> {
  const raw = env[HEALTHCHECK_URL_ENV];
  if (raw === undefined || raw.trim() === "") {
    return { healthy: true, detail: `${HEALTHCHECK_URL_ENV} is not set; nothing probed` };
  }

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { healthy: false, detail: `${HEALTHCHECK_URL_ENV} is not a valid URL` };
  }
  if (url.protocol !== "http:") {
    return { healthy: false, detail: `${HEALTHCHECK_URL_ENV} must use the http scheme` };
  }

  try {
    const status = await probe.get(url, timeoutMs);
    const healthy = status >= 200 && status <= 299;
    return { healthy, detail: `probe answered with status ${String(status)}` };
  } catch {
    return { healthy: false, detail: "probe failed: no answer within the time limit" };
  }
}

/**
 * The real probe: one GET over `node:http`, bounded by a total deadline.
 *
 * Invariant: it always settles within `timeoutMs` of the call. The deadline
 * is a wall-clock timer over the whole exchange, not a socket inactivity
 * timeout, so a peer that never answers and a peer that trickles bytes for
 * ever are both cut off, and a health check cannot hang its container
 * runtime.
 */
export const httpProbe: HealthProbe = {
  get(url, timeoutMs) {
    return new Promise<number>((resolve, reject) => {
      const req = request(url, { method: "GET", agent: false }, (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        res.once("end", () => {
          clearTimeout(deadline);
          resolve(status);
        });
        res.once("error", fail);
      });
      const deadline = setTimeout(() => {
        req.destroy(new Error("health probe timed out"));
      }, timeoutMs);
      function fail(error: Error): void {
        clearTimeout(deadline);
        reject(error);
      }
      req.once("error", fail);
      req.end();
    });
  },
};
