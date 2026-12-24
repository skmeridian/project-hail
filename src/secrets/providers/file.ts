import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretProvider, SecretRequest } from "../types.js";

/** A secret file larger than this is refused: it is almost certainly the wrong file. */
export const MAX_SECRET_FILE_BYTES = 65_536;

/**
 * The file-system boundary of the file provider. It reads at most `maxBytes`
 * and reports a larger file instead of returning part of it. Failures carry a
 * `code` such as `ENOENT` or `EACCES`, as Node's own errors do.
 */
export interface SecretFileReader {
  read(path: string, maxBytes: number): Promise<{ text: string; tooLarge: boolean }>;
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

/**
 * Turns a `file:` locator into a path. Accepts a plain absolute path
 * (`file:/run/secrets/x`, `file:C:\secrets\x`) and a file URL
 * (`file:///run/secrets/x`). Returns null for anything relative: a secret's
 * location must not depend on the directory the process happened to start in.
 */
export function secretFilePath(locator: string): string | null {
  if (locator.startsWith("//")) {
    try {
      return fileURLToPath(`file:${locator}`);
    } catch {
      return null;
    }
  }
  return isAbsolute(locator) ? locator : null;
}

/**
 * `file:/absolute/path` — a secret mounted as a file, the way container
 * platforms deliver them.
 *
 * Invariants: the path must be absolute; one trailing line ending (LF or
 * CRLF) is removed and nothing else is changed; an empty file is
 * `not-found`; the file's contents never appear in an error.
 */
export function createFileProvider(reader: SecretFileReader): SecretProvider {
  return {
    scheme: "file",
    experimental: false,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      const path = secretFilePath(locator);
      if (path === null) {
        throw new SecretError(
          "invalid",
          `secret '${name}': a file source needs an absolute path`,
          name,
        );
      }
      let read: { text: string; tooLarge: boolean };
      try {
        read = await reader.read(path, MAX_SECRET_FILE_BYTES);
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new SecretError("not-found", `secret '${name}': the file does not exist`, name);
        }
        if (code === "EACCES" || code === "EPERM") {
          throw new SecretError(
            "access-denied",
            `secret '${name}': the file is not readable`,
            name,
          );
        }
        if (code === "EISDIR") {
          throw new SecretError("invalid", `secret '${name}': the path is a directory`, name);
        }
        throw new SecretError("unavailable", `secret '${name}': the file could not be read`, name);
      }
      if (read.tooLarge) {
        throw new SecretError(
          "invalid",
          `secret '${name}': the file is larger than ${String(MAX_SECRET_FILE_BYTES)} bytes`,
          name,
        );
      }
      const value = read.text.replace(/\r?\n$/u, "");
      if (value === "") {
        throw new SecretError("not-found", `secret '${name}': the file is empty`, name);
      }
      return { secret: new Secret(value) };
    },
  };
}
