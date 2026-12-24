import type { LogFileSystem } from "../../src/observability/logFile.js";
import type { LogRecord, LogSink } from "../../src/observability/logging.js";
import type { HttpPost, HttpResponseLike, OtlpDeps } from "../../src/observability/otlp.js";
import type { DatagramSender } from "../../src/observability/statsd.js";
import type { FinishedSpan, IdSource, SpanSink } from "../../src/observability/tracing.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

/** A log sink that keeps records in memory. */
export class MemorySink implements LogSink {
  readonly records: LogRecord[] = [];
  flushes = 0;

  write(record: LogRecord): void {
    this.records.push(record);
  }

  flush(): Promise<void> {
    this.flushes += 1;
    return Promise.resolve();
  }
}

/** An in-memory file system for the rotating log sink. `failRename` simulates a file held open elsewhere. */
export class MemoryLogFiles implements LogFileSystem {
  readonly files = new Map<string, string>();
  failRename = false;

  size(path: string): number {
    return Buffer.byteLength(this.files.get(path) ?? "", "utf8");
  }

  append(path: string, text: string): void {
    this.files.set(path, (this.files.get(path) ?? "") + text);
  }

  rename(from: string, to: string): void {
    if (this.failRename) throw new Error("EBUSY");
    const content = this.files.get(from);
    if (content === undefined) return;
    this.files.delete(from);
    this.files.set(to, content);
  }

  remove(path: string): void {
    this.files.delete(path);
  }
}

/** A datagram sender that records payloads as text. */
export class RecordingSender implements DatagramSender {
  readonly packets: string[] = [];

  send(payload: Uint8Array): void {
    this.packets.push(Buffer.from(payload).toString("utf8"));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** One request seen by {@link FakeHttp}. */
export interface SeenRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** A scripted reply: a status with optional headers and body, or a network failure. */
export type ScriptedReply =
  | { readonly status: number; readonly headers?: Record<string, string>; readonly body?: string }
  | "network-error";

/** A fake HTTP endpoint. Replies are taken from the script in order; when it runs out, the answer is 200 `{}`. */
export class FakeHttp {
  readonly requests: SeenRequest[] = [];
  private readonly script: ScriptedReply[];

  constructor(script: ScriptedReply[] = []) {
    this.script = script;
  }

  readonly post: HttpPost = (url, init) => {
    this.requests.push({ url, headers: init.headers, body: JSON.parse(init.body) as unknown });
    const reply = this.script.shift() ?? { status: 200 };
    if (reply === "network-error") return Promise.reject(new Error("connection refused"));
    const headers = reply.headers ?? {};
    const response: HttpResponseLike = {
      status: reply.status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: () => Promise.resolve(reply.body ?? "{}"),
    };
    return Promise.resolve(response);
  };
}

/** OTLP dependencies over fakes; `sleeps` records every wait instead of waiting. */
export function otlpDeps(script: ScriptedReply[] = []): {
  deps: OtlpDeps;
  http: FakeHttp;
  log: MemoryLogger;
  sleeps: number[];
  clock: FakeClock;
} {
  const http = new FakeHttp(script);
  const log = new MemoryLogger();
  const sleeps: number[] = [];
  const clock = new FakeClock();
  const deps: OtlpDeps = {
    post: http.post,
    log,
    now: () => clock.now(),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
  return { deps, http, log, sleeps, clock };
}

/** A span sink that keeps finished spans in memory. */
export class MemorySpanSink implements SpanSink {
  readonly spans: FinishedSpan[] = [];

  add(span: FinishedSpan): void {
    this.spans.push(span);
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}

/** Identifiers that count up, so span ids in tests are predictable. */
export function countingIds(): IdSource {
  let trace = 0;
  let span = 0;
  return {
    traceId: () => (++trace).toString(16).padStart(32, "a"),
    spanId: () => (++span).toString(16).padStart(16, "b"),
  };
}
