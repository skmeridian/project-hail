// A tiny stand-in for `hail worker`, started as a real process by the
// supervisor's end-to-end tests. It follows the real protocol with the real
// code: it reports health with `runHealthChecks`, and asks `createClaimGate`
// before every "claim". Its queue and its generation store are the test's
// store server.
//
// It cannot outlive a test: it exits when the store server is gone and, as a
// last resort, after a fixed lifetime.
import type { Logger } from "../../../src/core/types.js";
import { GENERATION_ENV, createClaimGate } from "../../../src/supervisor/claimGate.js";
import { isGenerationState } from "../../../src/supervisor/generation.js";
import { runHealthChecks } from "../../../src/supervisor/health.js";
import type { GenerationCheckIn } from "../../../src/supervisor/store.js";

const MAX_LIFETIME_MS = 90_000;
const MAX_UNREACHABLE = 40;
const POLL_MS = 20;

const url = process.env["STORE_URL"] ?? "";
const id = process.env[GENERATION_ENV] ?? "";
const mode = process.env["WORKER_MODE"] ?? "healthy";

setTimeout(() => process.exit(70), MAX_LIFETIME_MS);
if (mode === "crash") process.exit(3);

let unreachable = 0;

async function call(
  path: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, ...input }),
    });
    const parsed: unknown = await response.json();
    unreachable = 0;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    unreachable += 1;
    if (unreachable >= MAX_UNREACHABLE) process.exit(71);
    throw err;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const store: GenerationCheckIn = {
  async checkIn() {
    const state = (await call("/checkin", {}))["state"];
    return isGenerationState(state) ? state : null;
  },
  async reportHealth(_id, report) {
    return (await call("/health", { report }))["applied"] === true;
  },
};

/** One "job": in flight from the moment it is announced until the test releases it. */
async function runJob(): Promise<void> {
  await call("/event", { type: "job-started" });
  for (;;) {
    const released = await call("/released", {}).catch(() => ({ released: false }));
    if (released["released"] === true) break;
    await sleep(POLL_MS);
  }
  await call("/event", { type: "job-finished" });
}

if (mode !== "silent") {
  const report = await runHealthChecks([
    {
      name: "config",
      run: () =>
        mode === "unhealthy" ? Promise.reject(new Error("unknown key")) : Promise.resolve(),
    },
  ]);
  await store.reportHealth(id, report);
}

const silentLog: Logger = { event: () => undefined, child: () => silentLog };
const gate = createClaimGate({ store, generationId: id, log: silentLog });

let inFlight: Promise<void> | null = null;
for (;;) {
  const directive = await gate.directive();
  if (directive === "drain") {
    // Stop claiming, let the in-flight job finish, then leave.
    if (inFlight !== null) await inFlight;
    process.exit(0);
  }
  if (directive === "claim" && inFlight === null) {
    inFlight = runJob().finally(() => {
      inFlight = null;
    });
    inFlight.catch(() => undefined);
  }
  await sleep(POLL_MS);
}
