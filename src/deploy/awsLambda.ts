/**
 * AWS Lambda wrapper for webhook ingest.
 *
 * It maps the HTTP event that a Lambda function URL or an API Gateway HTTP API
 * (payload format version 2.0) delivers onto the framework-free ingest
 * contract, and maps the answer back. It has no dependencies and does no IO of
 * its own. See `deploy/aws-lambda/README.md` for the documentation this was
 * written against.
 */
import {
  checkedResponse,
  lowerCaseHeaders,
  plainResponse,
  report,
  resolveMaxBodyBytes,
  stripPathPrefix,
} from "./shared.js";
import type { HandleWebhook, WebhookRequest, WebhookResponse, WrapperOptions } from "./types.js";

/**
 * The response object Lambda expects for payload format version 2.0.
 *
 * Invariant: `statusCode` is always set, so the platform never falls back to
 * inferring a 200 from an arbitrary object.
 */
export interface LambdaHttpResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly isBase64Encoded: boolean;
}

/** The handler function Lambda invokes. The event is validated, not trusted. */
export type LambdaHttpHandler = (event: unknown) => Promise<LambdaHttpResult>;

/** Outcome of mapping an event: a request for the handler, or a ready answer. */
export type LambdaMapping =
  | { readonly ok: true; readonly request: WebhookRequest }
  | { readonly ok: false; readonly response: WebhookResponse; readonly reason: string };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Upper bound on the decoded size of a base64 string, without decoding it. */
function base64DecodedLength(text: string): number {
  return Math.floor((text.length * 3) / 4);
}

/**
 * Maps a payload-format-2.0 HTTP event to a {@link WebhookRequest}.
 *
 * Invariants:
 * - The body bytes are reproduced exactly: a base64 body is decoded strictly
 *   (malformed base64 is refused, never "best effort" decoded) and a text body
 *   is encoded as UTF-8, which is how the platform decoded it.
 * - An event that is not a 2.0 HTTP event is refused with a 500 and never
 *   reaches the handler; it means the integration is misconfigured.
 * - A body over the cap is refused with 413 before it is decoded.
 */
export function mapLambdaEvent(event: unknown, options: WrapperOptions = {}): LambdaMapping {
  const unsupported = (reason: string): LambdaMapping => ({
    ok: false,
    response: plainResponse(500, "unsupported event"),
    reason,
  });

  if (!isRecord(event)) return unsupported("event is not an object");
  if (event["version"] !== "2.0") return unsupported("event is not payload format version 2.0");

  const context = event["requestContext"];
  const http = isRecord(context) ? context["http"] : undefined;
  const method = isRecord(http) ? http["method"] : undefined;
  if (typeof method !== "string" || method === "") return unsupported("event has no HTTP method");

  const rawPath = event["rawPath"];
  const contextPath = isRecord(http) ? http["path"] : undefined;
  const path = typeof rawPath === "string" ? rawPath : contextPath;
  if (typeof path !== "string" || !path.startsWith("/")) return unsupported("event has no path");

  const headerSource = event["headers"];
  const headers = lowerCaseHeaders(isRecord(headerSource) ? Object.entries(headerSource) : []);

  const body = event["body"];
  if (body !== undefined && body !== null && typeof body !== "string") {
    return unsupported("event body is not a string");
  }
  const text = body ?? "";
  const maxBodyBytes = resolveMaxBodyBytes(options);
  const tooLarge: LambdaMapping = {
    ok: false,
    response: plainResponse(413, "payload too large"),
    reason: "body exceeds the configured cap",
  };

  let rawBody: Uint8Array;
  if (event["isBase64Encoded"] === true) {
    // Whitespace is not part of the alphabet here: the platform emits none.
    if (text.length % 4 !== 0 || !BASE64.test(text)) {
      return {
        ok: false,
        response: plainResponse(400, "malformed body encoding"),
        reason: "body is flagged base64 but is not valid base64",
      };
    }
    // Three bytes per four characters, minus padding; checked before decoding.
    if (base64DecodedLength(text) - 2 > maxBodyBytes) return tooLarge;
    rawBody = new Uint8Array(Buffer.from(text, "base64"));
  } else {
    // A UTF-8 encoding is never shorter than the string's UTF-16 length.
    if (text.length > maxBodyBytes) return tooLarge;
    rawBody = new TextEncoder().encode(text);
  }
  if (rawBody.byteLength > maxBodyBytes) return tooLarge;

  return {
    ok: true,
    request: {
      method: method.toUpperCase(),
      path: stripPathPrefix(path, options.stripPathPrefix),
      headers,
      rawBody,
    },
  };
}

/**
 * Maps a {@link WebhookResponse} to the Lambda response object.
 *
 * Invariant: text is sent as text and bytes are sent base64-encoded with the
 * flag set, so the client receives exactly the handler's body.
 */
export function toLambdaResult(response: WebhookResponse): LambdaHttpResult {
  const checked = checkedResponse(response);
  const { body } = checked;
  if (typeof body === "string") {
    return {
      statusCode: checked.status,
      headers: { ...checked.headers },
      body,
      isBase64Encoded: false,
    };
  }
  return {
    statusCode: checked.status,
    headers: { ...checked.headers },
    body: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("base64"),
    isBase64Encoded: true,
  };
}

/**
 * Wraps the ingest handler as an AWS Lambda handler.
 *
 * Invariants:
 * - The wrapper holds no state between invocations and decides nothing: it
 *   maps, calls the handler once, and maps back.
 * - A thrown error becomes a bare 500 (so the code host redelivers) and its
 *   text never appears in the response.
 */
export function createLambdaHandler(
  handleWebhook: HandleWebhook,
  options: WrapperOptions = {},
): LambdaHttpHandler {
  return async (event) => {
    const mapping = mapLambdaEvent(event, options);
    if (!mapping.ok) {
      if (mapping.response.status >= 500) report(options, new Error(mapping.reason));
      return toLambdaResult(mapping.response);
    }
    try {
      return toLambdaResult(await handleWebhook(mapping.request));
    } catch (error) {
      report(options, error);
      return toLambdaResult(plainResponse(500, "internal error"));
    }
  };
}
