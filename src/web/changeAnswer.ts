/** A signed message waiting to be judged by Hail. Its contents stay opaque here. */
export interface WaitingChange {
  readonly id: string;
  readonly raw: string;
  readonly signature: string;
}

/** The largest answer that is sent or taken. */
export const MAX_ANSWER_BYTES = 400 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/u;
const fits = (text: string): boolean => Buffer.byteLength(text, "utf8") <= MAX_ANSWER_BYTES;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** As many as fit, from the first. The others go with the next answer. */
export function encodeAnswer(changes: readonly WaitingChange[]): string {
  const text = JSON.stringify({ schema: 1, changes });
  return fits(text) || changes.length === 0 ? text : encodeAnswer(changes.slice(0, -1));
}

export function parseAnswer(raw: string): readonly WaitingChange[] | null {
  if (!fits(raw)) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "changes,schema") return null;
  if (value["schema"] !== 1 || !Array.isArray(value["changes"]) || value["changes"].length > 20)
    return null;
  const ids = new Set<string>();
  const changes: WaitingChange[] = [];
  for (const item of value["changes"]) {
    if (!isRecord(item) || Object.keys(item).sort().join(",") !== "id,raw,signature") return null;
    const { id, raw: message, signature } = item;
    if (
      typeof id !== "string" ||
      !UUID.test(id) ||
      ids.has(id) ||
      typeof message !== "string" ||
      Buffer.byteLength(message, "utf8") < 1 ||
      Buffer.byteLength(message, "utf8") > 16_384 ||
      typeof signature !== "string" ||
      !SIGNATURE.test(signature)
    )
      return null;
    ids.add(id);
    changes.push({ id, raw: message, signature });
  }
  return changes;
}
