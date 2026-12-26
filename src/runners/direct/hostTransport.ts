import type { ModelClient } from "../types.js";
import { ProviderProtocolError } from "./errors.js";
import { PROTOCOL_HEADERS } from "./http.js";

/** Statuses for which a response must not carry a body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Presents the host-mediated {@link ModelClient} as the `fetch` shape the
 * provider clients are written against, so there is one request path whether
 * the host hands out the mediated client or (contract v1) a raw `fetch`.
 *
 * What changes when the host mediates:
 * - Only the path below the configured endpoint, the JSON body and the
 *   headers in `PROTOCOL_HEADERS` are passed on. Every other header is
 *   dropped: the host attaches the credential itself, so this code never
 *   holds a key.
 * - A URL outside the configured base is refused before anything is sent.
 * - Only `POST` exists. The response body arrives whole, so a streamed reply
 *   is parsed after the fact and gives no incremental activity.
 */
export function fetchThroughModelClient(model: ModelClient, baseUrl: string): typeof fetch {
  const base = baseUrl.replace(/\/+$/u, "");
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${base}/`)) {
      throw new ProviderProtocolError("request does not target the configured endpoint");
    }
    if ((init?.method ?? "GET") !== "POST" || typeof init?.body !== "string") {
      throw new ProviderProtocolError(
        "the host-mediated model client supports only POST with a JSON body",
      );
    }
    const signal = init.signal ?? undefined;
    const headers = Object.fromEntries(
      [...new Headers(init.headers)].filter(([name]) => PROTOCOL_HEADERS.includes(name)),
    );
    const response = await model.post(url.slice(base.length), JSON.parse(init.body) as unknown, {
      headers,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599) {
      throw new ProviderProtocolError("the model endpoint returned an invalid status");
    }
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : response.body, {
      status: response.status,
      headers: { ...response.headers },
    });
  };
}
