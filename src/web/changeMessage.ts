import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { isValidRepoSlug } from "../util/threadKey.js";
import type { GivenPlace } from "../core/issueStatus.js";

const PREFIX = Buffer.from("hail-site-change-v1\n", "utf8");
const MAX_BYTES = 16 * 1024;
const MAX_VALUE_BYTES = 4 * 1024;
const KEY_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const PUBLIC_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** One setting that a person changed, or took back to what the file says (`remove`). */
export interface ChangeEntry {
  readonly repo: string | null;
  readonly path: string;
  readonly value?: unknown;
  readonly remove?: true;
  readonly until: string | null;
}
/** Where a person put an issue or pull request in the line, or saw it. Null: nobody ordered it. */
export type SiteOrder = GivenPlace;
/** One issue or pull request that a person moved. */
export interface OrderEntry {
  readonly repo: string;
  readonly kind: "issue" | "pull-request";
  readonly number: number;
  /** What the person saw, so that nobody undoes the order of another person unseen. */
  readonly seen: SiteOrder | null;
  readonly to: SiteOrder | null;
}
/** What a person asked for on the website, as its private key signed it. */
export type ChangeMessage = MessageBase &
  (
    | { readonly set: readonly ChangeEntry[]; readonly order?: never }
    | { readonly order: readonly OrderEntry[]; readonly set?: never }
  );
interface MessageBase {
  readonly schema: 1;
  readonly site: string;
  readonly id: string;
  readonly account: string;
  readonly at: string;
  readonly revision: number;
}
export type ChangeMessageReason = "signature" | "shape" | "site" | "too-old" | "from-the-future";

/** Each key names its kind, so that the private one can never pass where the public one belongs. */
const decodeKey = (kind: "public" | "private", text: string): Buffer | null => {
  const named = `ed25519-${kind}:`;
  const key = text.startsWith(named) ? text.slice(named.length) : "";
  if (!/^[A-Za-z0-9_-]{43}$/u.test(key)) return null;
  const bytes = Buffer.from(key, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === key ? bytes : null;
};
const keyObject = (bytes: Buffer, prefix: Buffer, type: "private" | "public") =>
  type === "private"
    ? createPrivateKey({ key: Buffer.concat([prefix, bytes]), format: "der", type: "pkcs8" })
    : createPublicKey({ key: Buffer.concat([prefix, bytes]), format: "der", type: "spki" });

/** For the website. The text is signed as it is sent. @throws {TypeError} without the key's text. */
export function signMessage(privateKey: string, raw: string): string {
  const key = decodeKey("private", privateKey);
  if (key === null) throw new TypeError("Invalid Ed25519 private key");
  return sign(
    null,
    Buffer.concat([PREFIX, Buffer.from(raw, "utf8")]),
    keyObject(key, KEY_PREFIX, "private"),
  ).toString("base64url");
}

/** Whether something can be signed with it. */
export const isPrivateKey = (text: string): boolean => decodeKey("private", text) !== null;

export function verifyMessage(publicKey: string, raw: string, signature: string): boolean {
  const key = decodeKey("public", publicKey);
  if (key === null || !/^[A-Za-z0-9_-]{86}$/u.test(signature)) return false;
  try {
    return verify(
      null,
      Buffer.concat([PREFIX, Buffer.from(raw, "utf8")]),
      keyObject(key, PUBLIC_PREFIX, "public"),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const time = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const origin = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === value &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
};
export const validChangeJson = (value: unknown, depth = 1): boolean => {
  if (depth > 6) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => validChangeJson(item, depth + 1));
  return record(value) && Object.keys(value).every((key) => validChangeJson(value[key], depth + 1));
};
/** The same depth and byte bound used for a signed website setting value. */
export function validChangeValue(value: unknown): boolean {
  if (!validChangeJson(value)) return false;
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") <= MAX_VALUE_BYTES;
  } catch {
    return false;
  }
}

function parseShape(raw: string): ChangeMessage | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!record(value)) return null;
  if (
    value["schema"] !== 1 ||
    typeof value["site"] !== "string" ||
    value["site"].length > 2048 ||
    !origin(value["site"]) ||
    !uuid(value["id"]) ||
    typeof value["account"] !== "string" ||
    !/^\d{1,20}$/u.test(value["account"]) ||
    !time(value["at"]) ||
    typeof value["revision"] !== "number" ||
    !Number.isSafeInteger(value["revision"]) ||
    value["revision"] < 0 ||
    (Object.hasOwn(value, "set") ? 1 : 0) + (Object.hasOwn(value, "order") ? 1 : 0) !== 1
  )
    return null;
  if (Object.hasOwn(value, "set")) {
    if (
      Object.keys(value).sort().join(",") !== "account,at,id,revision,schema,set,site" ||
      !Array.isArray(value["set"]) ||
      value["set"].length < 1 ||
      value["set"].length > 20
    )
      return null;
    for (const entry of value["set"]) {
      if (
        !record(entry) ||
        typeof entry["path"] !== "string" ||
        entry["path"].length < 1 ||
        entry["path"].length > 256 ||
        (entry["repo"] !== null &&
          (typeof entry["repo"] !== "string" || !isValidRepoSlug(entry["repo"])))
      )
        return null;
      if (entry["until"] !== null && !time(entry["until"])) return null;
      if (entry["remove"] === true) {
        if (Object.keys(entry).sort().join(",") !== "path,remove,repo,until") return null;
      } else {
        if (
          Object.keys(entry).sort().join(",") !== "path,repo,until,value" ||
          !Object.hasOwn(entry, "value") ||
          !validChangeValue(entry["value"])
        )
          return null;
      }
    }
    return value as unknown as ChangeMessage;
  }
  if (
    Object.keys(value).sort().join(",") !== "account,at,id,order,revision,schema,site" ||
    !Array.isArray(value["order"]) ||
    value["order"].length < 1 ||
    value["order"].length > 20
  )
    return null;
  return value["order"].every(isOrderEntry) ? (value as unknown as ChangeMessage) : null;
}

/** Whether Hail can read it. Whether it follows it is decided there. */
export const isMessageText = (raw: string): boolean => parseShape(raw) !== null;

const isPositive = (value: unknown, most: number): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= most;

function isOrder(value: unknown): boolean {
  if (value === null) return true;
  if (!record(value) || Object.keys(value).sort().join(",") !== "kind,position") return false;
  const { kind, position } = value;
  if (kind === "position") return isPositive(position, 1000);
  return (kind === "next" || kind === "not-now") && position === null;
}

const isOrderEntry = (value: unknown): boolean =>
  record(value) &&
  Object.keys(value).sort().join(",") === "kind,number,repo,seen,to" &&
  typeof value["repo"] === "string" &&
  isValidRepoSlug(value["repo"]) &&
  (value["kind"] === "issue" || value["kind"] === "pull-request") &&
  isPositive(value["number"], 2_147_483_647) &&
  isOrder(value["seen"]) &&
  isOrder(value["to"]);

export type ReadMessageResult =
  | { readonly ok: true; readonly message: ChangeMessage }
  | { readonly ok: false; readonly reason: ChangeMessageReason };
/**
 * Pure. The signature comes before everything else, so nothing that somebody
 * else wrote is ever parsed. What the message asks for is not judged here.
 */
export function readMessage(
  publicKeys: readonly string[],
  raw: string,
  signature: string,
  options: { readonly sites: readonly string[]; readonly now: Date },
): ReadMessageResult {
  if (
    publicKeys.length < 1 ||
    publicKeys.length > 2 ||
    !publicKeys.some((key) => verifyMessage(key, raw, signature))
  )
    return { ok: false, reason: "signature" };
  const message = parseShape(raw);
  if (message === null) return { ok: false, reason: "shape" };
  if (!options.sites.includes(message.site)) return { ok: false, reason: "site" };
  const skew = Date.parse(message.at) - options.now.getTime();
  if (skew < -60 * 60_000) return { ok: false, reason: "too-old" };
  if (skew > 5 * 60_000) return { ok: false, reason: "from-the-future" };
  return { ok: true, message };
}
