import type { ReviewThread } from "../../forge/types.js";
import { tagHint } from "../notices.js";
import { placesOf } from "./places.js";

const MAX_NAMED = 5;
const MAX_THREADS = 10;
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/u;
/** An address as code hosts write them. Any other is left out, and the file and line are named. */
const PLAIN_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._~/?#=&%-]{1,300}$/u;

const plain = (id: string): string => (PLAIN_ID.test(id) ? id : "(not readable)");

/** The number of threads and where each is: its address, or its file and line. Pure. */
function describeThreads(threads: readonly ReviewThread[]): string {
  const named = threads.slice(0, MAX_THREADS).map((thread) => {
    const { url } = thread;
    return url !== undefined && PLAIN_URL.test(url) ? url : placesOf([thread]);
  });
  const more = threads.length - named.length;
  const list = [...named, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
  return `${String(threads.length)} open comment thread(s): ${list}`;
}

const REPLY =
  "To let a comment thread count, reply in it. When somebody who can write to this repository has replied, Hail does not merge until the thread is resolved.";

/**
 * What people are told about the requests for changes and the open threads of
 * one account that do not block. Pure. Holds no text of a review or a comment
 * and no login.
 */
export function describeUncounted(about: {
  readonly accountId: string;
  readonly reviewIds: readonly string[];
  readonly threads: readonly ReviewThread[];
  /** True when threads by such an account do not block here. False: Hail starts no merge while one is open. */
  readonly threadsPass: boolean;
  readonly holdTag: string;
}): string {
  const reviews = about.reviewIds.slice(0, MAX_NAMED).map(plain).join(", ");
  const made = [
    ...(reviews === "" ? [] : [`a request for changes (review: ${reviews})`]),
    ...(about.threads.length === 0 ? [] : [describeThreads(about.threads)]),
  ];
  return [
    "**A review by an account that cannot write here does NOT block the merge.**",
    `The account with id ${plain(about.accountId)} cannot write to this repository and has no role in Hail. It made ${made.join(", and ")}. The same holds for what it adds later.`,
    "Hail merges when everything else allows it, and gives none of this text to the fixer. Please read it.",
    ...(about.threadsPass
      ? []
      : [
          "A comment thread is different: Hail starts no merge while one is open, whoever opened it. Somebody has to resolve it.",
        ]),
    `- To stop the merge, comment ${tagHint(about.holdTag)} or request changes yourself.`,
    ...(about.threadsPass ? [`- ${REPLY}`] : []),
    "- To let the reviews of every person block, set `approval.change_requests` to `everyone` for this repository.",
  ].join("\n\n");
}

/** What people are told about threads that came after the first comment about their accounts. Pure. */
export function describeMoreThreads(
  threads: readonly ReviewThread[],
  { holdTag, last }: { readonly holdTag: string; readonly last: boolean },
): string {
  return [
    "**More comment threads do NOT block the merge.**",
    `Accounts that cannot write to this repository opened ${describeThreads(threads)}. Please read them.`,
    ...(last
      ? [
          "This is the last comment about such threads on this pull request. Hail names no later one.",
        ]
      : []),
    `- ${REPLY}`,
    `- To stop the merge, comment ${tagHint(holdTag)}.`,
  ].join("\n\n");
}
