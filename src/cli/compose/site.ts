import type { HailConfig } from "../../config/types.js";
import { createLogger } from "../../core/log.js";
import { createLocalSiteServer } from "../../web/localServer.js";
import { composeLocalSite } from "./localSite.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** Serves the status site until the process is asked to stop. */
export async function runSite(
  config: HailConfig,
  runtime: HostRuntime,
  listen: { readonly host: string; readonly port: number },
): Promise<void> {
  const logger = createLogger({
    clock: runtime.clock,
    sinks: [{ write: (line) => runtime.logLine(line) }],
  });
  const log = (event: string, fields?: Readonly<Record<string, string | number>>): void => {
    logger.event(event, fields);
  };
  const handle = composeLocalSite(config, runtime, log);
  const origin = config.website?.local?.origin ?? "";
  const server = createLocalSiteServer({ handle, origin, log, clock: runtime.clock });
  let removeStop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    removeStop = runtime.onStop(resolve);
  });
  try {
    await server.listen(listen).catch((error: unknown) => {
      const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
      throw new ComposeError(`cannot listen on the address given by --host and --port (${code})`);
    });
    await stopped;
    await server.close(10_000);
  } finally {
    removeStop();
  }
}
