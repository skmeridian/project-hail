import { createSocket } from "node:dgram";
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

import type { LogFileSystem } from "./logFile.js";
import type { DatagramSender } from "./statsd.js";
import type { IdSource } from "./tracing.js";

/**
 * The thin Node adapters of this module's IO interfaces. Everything else in
 * `src/observability` is pure or takes one of these as a dependency, so this
 * file is the only place that touches the file system, a socket or the
 * random source.
 */

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The real file system for {@link LogFileSystem}. Creates the log directory on first append. */
export function nodeLogFileSystem(): LogFileSystem {
  let ensured = false;
  return {
    size: (path) => {
      try {
        return statSync(path).size;
      } catch (error) {
        if (isMissing(error)) return 0;
        throw error;
      }
    },
    append: (path, text) => {
      if (!ensured) {
        mkdirSync(dirname(path), { recursive: true });
        ensured = true;
      }
      appendFileSync(path, text, "utf8");
    },
    rename: (from, to) => {
      try {
        renameSync(from, to);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
    remove: (path) => {
      rmSync(path, { force: true });
    },
  };
}

/**
 * A UDP sender for {@link DatagramSender}. UDP is fire-and-forget: a send
 * error is ignored, and the socket does not keep the process alive.
 */
export function udpSender(host: string, port: number): DatagramSender {
  const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
  socket.on("error", () => {
    // Metrics over UDP are best effort; there is nobody to report this to.
  });
  socket.unref();
  let closed = false;
  return {
    send: (payload) => {
      if (closed) return;
      socket.send(payload, port, host, () => {
        // The callback only exists so a send error is not thrown.
      });
    },
    close: () =>
      new Promise((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        socket.close(() => {
          resolve();
        });
      }),
  };
}

/** Trace and span identifiers from the operating system's random source. */
export function randomIdSource(): IdSource {
  return {
    traceId: () => randomBytes(16).toString("hex"),
    spanId: () => randomBytes(8).toString("hex"),
  };
}
