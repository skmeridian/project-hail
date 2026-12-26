const MINUTES = 20;

/**
 * How long an agent may print nothing before its run is ended, unless
 * `agents.<id>.idle_timeout` says otherwise: as the setting is written, and in
 * milliseconds for code that judges a silent run without the configuration.
 *
 * Long enough for a test or an install that runs quietly. A run that gave its
 * final answer does not wait for it: that silence has a much shorter limit.
 */
export const DEFAULT_IDLE_TIMEOUT = `${String(MINUTES)}m`;
export const DEFAULT_IDLE_TIMEOUT_MS = MINUTES * 60_000;
