/**
 * Azure Functions wrapper for webhook ingest (Node.js v4 programming model).
 *
 * It maps the fetch-style `HttpRequest` that an HTTP trigger passes to its
 * handler onto the framework-free ingest contract, and maps the answer back
 * to an `HttpResponseInit`. It does not import `@azure/functions`: the two
 * shapes are declared structurally below, so the deployment package supplies
 * that library and this code stays dependency-free. See
 * `deploy/azure-functions/README.md` for the documentation this was written
 * against.
 */
import {
  checkedResponse,
  lowerCaseHeaders,
  plainResponse,
  report,
  resolveMaxBodyBytes,
  stripPathPrefix,
} from "./shared.js";
import type { HandleWebhook, WebhookResponse } from "../webhook/types.js";
import type { WrapperOptions } from "./types.js";

/**
 * The part of the v4 `HttpRequest` the wrapper reads.
 *
 * Invariant: the body is read once, as bytes: chunk by chunk from `body`
 * when the platform exposes the stream, otherwise through `arrayBuffer()`.
 * The wrapper never calls `text()` or `json()`, which would decode it.
 */
export interface AzureHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Iterable<[string, string]>;
  /** The body as a byte stream; `null` or absent when there is none to stream. */
  readonly body?: AzureBodyStream | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The part of a web `ReadableStream` of bytes the wrapper reads. */
export interface AzureBodyStream {
  getReader(): AzureBodyReader;
}

/** The part of a web stream reader the wrapper uses. */
export interface AzureBodyReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
  cancel(reason?: unknown): Promise<void>;
}

/**
 * Reads the request body, or returns `null` as soon as it is known to be
 * larger than `maxBytes`.
 *
 * Invariant: with a body stream, at most `maxBytes` plus one chunk is ever
 * held in memory, whatever length the sender declared or omitted; the rest
 * of an oversize body is cancelled, not read. Without a stream the platform
 * has already buffered the body and only the size check remains.
 */
async function readCappedBody(
  request: AzureHttpRequest,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const stream = request.body;
  if (stream === undefined || stream === null) {
    const whole = new Uint8Array(await request.arrayBuffer());
    return whole.byteLength > maxBytes ? null : whole;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return whole;
}

/**
 * The part of the v4 `HttpResponseInit` the wrapper returns.
 *
 * Invariant: `status` is always set; the platform default of 200 is never relied on.
 */
export interface AzureHttpResponseInit {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The handler function registered with `app.http(...)`. The context argument is unused. */
export type AzureHttpHandler = (
  request: AzureHttpRequest,
  context?: unknown,
) => Promise<AzureHttpResponseInit>;

function toAzureResponse(response: WebhookResponse): AzureHttpResponseInit {
  const checked = checkedResponse(response);
  return { status: checked.status, headers: { ...checked.headers }, body: checked.body };
}

/**
 * Wraps the ingest handler as an Azure Functions v4 HTTP handler.
 *
 * Invariants:
 * - The handler receives the request bytes exactly as the platform delivered
 *   them, and the path with the configured route prefix removed.
 * - A request whose declared or actual size is over the cap is answered with
 *   413 and never reaches the handler; a declared oversize is refused without
 *   reading the body, and an undeclared one stops being read at the cap.
 * - The wrapper holds no state between invocations. A thrown error becomes a
 *   bare 500 (so the code host redelivers) and its text never appears in the
 *   response.
 */
export function createAzureFunctionsHandler(
  handleWebhook: HandleWebhook,
  options: WrapperOptions = {},
): AzureHttpHandler {
  const maxBodyBytes = resolveMaxBodyBytes(options);
  return async (request) => {
    try {
      const headers = lowerCaseHeaders(request.headers);

      const declared = headers["content-length"];
      if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBodyBytes) {
        return toAzureResponse(plainResponse(413, "payload too large"));
      }

      const path = new URL(request.url).pathname;
      const rawBody = await readCappedBody(request, maxBodyBytes);
      if (rawBody === null) {
        return toAzureResponse(plainResponse(413, "payload too large"));
      }

      const response = await handleWebhook({
        method: request.method.toUpperCase(),
        path: stripPathPrefix(path, options.stripPathPrefix),
        headers,
        rawBody,
      });
      return toAzureResponse(response);
    } catch (error) {
      report(options, error);
      return toAzureResponse(plainResponse(500, "internal error"));
    }
  };
}
