/**
 * The reason of the signal that ends a running agent because its step may not
 * go on. `why` is what the step ends with.
 */
export class RunStoppedError extends Error {
  constructor(readonly why: Error) {
    super(`the run was stopped: ${why.message}`);
    this.name = "RunStoppedError";
  }
}

/**
 * Throws the {@link RunStoppedError} that ended the signal, if one did. For
 * the moment a run came back: what it answered must not count any more.
 */
export function throwIfStopped(signal: AbortSignal): void {
  const reason: unknown = signal.reason;
  if (reason instanceof RunStoppedError) throw reason;
}
