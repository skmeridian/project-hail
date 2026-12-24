import { canRun } from "./types.js";
import type { Handler, HandlerRegistry, JobKind, JobNeed } from "./types.js";

/**
 * Creates an empty handler registry. Registration is strict: a kind has at
 * most one handler, so two modules can never both believe they own a kind and
 * the handler that runs never depends on registration order.
 */
export function createHandlerRegistry(): HandlerRegistry {
  const handlers = new Map<JobKind, Handler>();
  return {
    register(kind: JobKind, handler: Handler): void {
      if (handlers.has(kind)) {
        throw new Error(`a handler for job kind "${kind}" is already registered`);
      }
      handlers.set(kind, handler);
    },
    get(kind: JobKind): Handler | undefined {
      return handlers.get(kind);
    },
    kinds(): readonly JobKind[] {
      return [...handlers.keys()];
    },
  };
}

/**
 * The kinds a worker may claim: those that have a handler AND whose needs the
 * worker's capabilities satisfy. A worker therefore never claims a job it
 * cannot run, which is what keeps agent jobs off hosts with no checkout and
 * lets a function-sized worker serve only short jobs.
 */
export function claimableKinds(
  registry: HandlerRegistry,
  capabilities: ReadonlySet<JobNeed>,
): JobKind[] {
  return registry.kinds().filter((kind) => canRun(kind, capabilities));
}
