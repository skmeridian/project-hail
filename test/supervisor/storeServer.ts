// Lets real child processes in a test reach the test's in-memory generation
// store over loopback HTTP, the way a real worker reaches Postgres. It also
// plays the job queue: a worker announces the jobs it starts and finishes,
// and a job stays in flight until the test releases it.
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import type { GenerationState } from "../../src/supervisor/generation.js";
import { parseHealthReport } from "../../src/supervisor/health.js";
import type { GenerationStore } from "../../src/supervisor/store.js";

/** Something a worker told the server. */
export interface WorkerEvent {
  readonly generation: string;
  readonly type: string;
  /** The generation's stored state when the event arrived. */
  readonly state: GenerationState | null;
}

/** A running store server. */
export interface StoreServer {
  readonly url: string;
  readonly events: WorkerEvent[];
  /** Lets every in-flight and future job finish. */
  release(): void;
  /** How many events of a type a generation sent. */
  count(generation: string, type: string): number;
  close(): Promise<void>;
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

/** Starts the server on a free loopback port. */
export async function startStoreServer(generations: GenerationStore): Promise<StoreServer> {
  const events: WorkerEvent[] = [];
  let released = false;

  const answer = async (path: string, input: Record<string, unknown>): Promise<unknown> => {
    const id = typeof input["id"] === "string" ? input["id"] : "";
    switch (path) {
      case "/checkin":
        return { state: await generations.checkIn(id) };
      case "/health":
        return { applied: await generations.reportHealth(id, parseHealthReport(input["report"])) };
      case "/event": {
        const type = typeof input["type"] === "string" ? input["type"] : "unknown";
        events.push({ generation: id, type, state: (await generations.get(id))?.state ?? null });
        return {};
      }
      case "/released":
        return { released };
      default:
        return null;
    }
  };

  const server = createServer((request, response) => {
    void (async () => {
      const result = await answer(request.url ?? "", await body(request));
      response.writeHead(result === null ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(result ?? {}));
    })().catch(() => {
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    events,
    release: () => {
      released = true;
    },
    count: (generation, type) =>
      events.filter((event) => event.generation === generation && event.type === type).length,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
