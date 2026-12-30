/** How long the settings must stay the same, so that several changes cost one restart. */
export const SETTINGS_QUIET_MS = 60_000;
/** The longest that a stream of changes puts a restart off. */
export const SETTINGS_LATEST_MS = 5 * 60_000;

export interface SettingsSeen {
  /** When this process first saw settings other than those it runs with. Null: never. */
  readonly firstAt: number | null;
  /** When it last saw them change again. */
  readonly lastAt: number | null;
  /** When one of the changes it runs with ends by itself. */
  readonly endsAt: number | null;
}

/** Whether a running process should start again with new settings. Pure. */
export function settingsAreDue({ firstAt, lastAt, endsAt }: SettingsSeen, now: number): boolean {
  if (endsAt !== null && now >= endsAt) return true;
  if (firstAt === null || lastAt === null) return false;
  return now - lastAt >= SETTINGS_QUIET_MS || now - firstAt >= SETTINGS_LATEST_MS;
}
