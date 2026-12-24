import type { JsonObject } from "../core/types.js";
import type { WebhookResponse } from "./types.js";

/**
 * Builds a JSON response. Every response of the webhook module is made here,
 * so a body is always a small fixed-shape object: never an error message, a
 * stack trace, a header echo or any part of the request.
 */
export function jsonResponse(
  status: number,
  body: JsonObject,
  headers: Readonly<Record<string, string>> = {},
): WebhookResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}

/**
 * The name of a thrown value's class, for logs. Only the name is logged:
 * an error message can carry request text or a connection string.
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
