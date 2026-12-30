/** When the website says by mail that no report comes any more, and when that it is over. */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RETRY_MS = 10 * MINUTE;
const MAILS_PER_SILENCE = 7;

/** Times and counts only, in milliseconds. It outlives the report, which is deleted after a day. */
export interface Silence {
  readonly everySeconds: number;
  readonly arrivedAt: number;
  /** Mails sent about the present silence. */
  readonly told: number;
  /** How long the silence was that ended and has no mail about its end yet. */
  readonly ended: number | null;
  /** No mail before this time: the pause after a mail, or after one that failed. */
  readonly notBefore: number;
}

export type SilenceMail =
  | { readonly kind: "back"; readonly silentForMs: number }
  | { readonly kind: "silent"; readonly since: number; readonly last: boolean };

export function reportArrived(
  previous: Silence | null,
  everySeconds: number,
  now: number,
): Silence {
  const ended =
    previous !== null && previous.told > 0
      ? Math.max(0, now - previous.arrivedAt)
      : (previous?.ended ?? null);
  return { everySeconds, arrivedAt: now, told: 0, ended, notBefore: 0 };
}

/** When the next mail is due, or null when none is before the next report. */
export function nextMailAt(state: Silence): number | null {
  if (state.ended !== null) return Math.max(state.arrivedAt, state.notBefore);
  if (state.told >= MAILS_PER_SILENCE) return null;
  const quiet = Math.max(15 * MINUTE, 5 * state.everySeconds * 1000);
  return Math.max(state.arrivedAt + quiet, state.notBefore);
}

export function dueMail(state: Silence, now: number): SilenceMail | null {
  const at = nextMailAt(state);
  if (at === null || now < at) return null;
  if (state.ended !== null) return { kind: "back", silentForMs: state.ended };
  return { kind: "silent", since: state.arrivedAt, last: state.told + 1 >= MAILS_PER_SILENCE };
}

/** `current` is read again after sending, because a report may have arrived meanwhile. */
export function mailSent(current: Silence, mail: SilenceMail, now: number): Silence {
  if (mail.kind === "back") return { ...current, ended: null, notBefore: 0 };
  if (current.arrivedAt !== mail.since)
    return { ...current, ended: Math.max(0, current.arrivedAt - mail.since) };
  return { ...current, told: current.told + 1, notBefore: now + DAY };
}

export function mailFailed(current: Silence, mail: SilenceMail, now: number): Silence {
  if (mail.kind === "silent" && current.arrivedAt !== mail.since) return current;
  return { ...current, notBefore: now + RETRY_MS };
}

/** Fixed sentences and times: no repository, no address, nothing out of a report. */
export function mailText(mail: SilenceMail): { readonly subject: string; readonly text: string } {
  if (mail.kind === "back")
    return {
      subject: "Hail is reporting again",
      text: `Hail has sent a report again after ${inWords(mail.silentForMs)} of silence.\n`,
    };
  return {
    subject: "Hail has stopped reporting",
    text: [
      `Hail has sent no report since ${utc(mail.since)}.`,
      "Its computer may be off or without network, or Hail or its timer may have stopped.",
      "",
      "What to check:",
      "- the computer is on",
      "- the timer hail-publish is running",
      "- what `hail doctor` says",
      "",
      mail.last
        ? "This is the last mail until a report comes."
        : "The next mail comes in 24 hours if there is still no report.",
      "",
    ].join("\n"),
  };
}

function utc(time: number): string {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function inWords(milliseconds: number): string {
  const minutes = Math.max(1, Math.round(milliseconds / MINUTE));
  const count = (amount: number, unit: string) =>
    amount === 0 ? [] : [`${amount} ${unit}${amount === 1 ? "" : "s"}`];
  return [
    ...count(Math.floor(minutes / 1440), "day"),
    ...count(Math.floor((minutes % 1440) / 60), "hour"),
    ...count(minutes % 60, "minute"),
  ].join(", ");
}
