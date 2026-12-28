/**
 * Turns issue, pull request, merge request and work item references in agent
 * text into plain words, so no host links or closes from a commit message or
 * a summary. Pure. The host runs this before it keeps either, and writes the
 * real link itself. Nothing calls it yet.
 *
 * Every `#<digits>`, `!<digits>`, `GH-<digits>`, `AB#<digits>`,
 * `owner/repo#<digits>`, `group/sub/repo!<digits>`, `repo#<digits>`,
 * `[work_item:<digits>]`, and any URL, also one without `https://`, whose path is an issue, pull request, merge request or work item (GitHub,
 * GitLab, Gitea, Bitbucket, Azure DevOps) becomes `issue N`, `pull request N`,
 * `merge request N` or `work item N`. A repository named by the reference is
 * kept as `in owner/repo`, with every group of the path. `C#12` cannot be told
 * from a project of that name and is rewritten too. Words beside the reference do not matter. `_` and
 * `*` are not part of the number, so markdown emphasis cannot hide it.
 * A bare tracker path such as `/work_items/12` is included; `src/issues/12`
 * is not, because a letter or digit stands against the slash.
 *
 * A colour with a letter in it (`#fff`) is no reference and is left. A number
 * is rewritten everywhere, also `#123456` and also inside a code span: a
 * commit message is not markdown, so backticks would not stop a host there.
 *
 * The plain words contain none of the markers, so a second pass changes
 * nothing. No zero-width character is inserted. Line endings stay as they were.
 */

const URL_RE =
  // eslint-disable-next-line no-control-regex -- a control character ends a URL
  /\b(?:https?:\/\/|www\.|(?:[a-z0-9-]{1,63}\.){1,10}[a-z]{2,63}(?::\d{1,5})?\/)[^\s<>"'`)\]\u0000-\u001f]+/giu;
const MARKER =
  /\/(?:_workitems\/edit|work_items|work-items|_workitems|merge_requests|merge-requests|pull-requests|pull-request|pullrequest|pulls|pull|issues|issue)\/(\d{1,10})(?!\d)/iu;
const TRACKER_PATH =
  /(^|[^A-Za-z0-9/])\/(_workitems\/edit|work_items|work-items|_workitems|merge_requests|merge-requests|pull-requests|pull-request|pullrequest|pulls|pull|issues|issue)\/(\d{1,10})(?![A-Za-z0-9])/giu;
/** Every part may start with a dot (`owner/.github`). `..` is no part: no letter or digit follows it. */
const PROJECT =
  "\\.?[A-Za-z0-9][A-Za-z0-9._-]{0,254}(?:/[._]?[A-Za-z0-9][A-Za-z0-9._-]{0,254}){0,20}";
const PROJECT_REF = new RegExp(
  `(^|[^A-Za-z0-9./-])((?:\\.{1,2}/){1,5}|/?)(${PROJECT})([#!])(\\d{1,10})(?![A-Za-z0-9])`,
  "gu",
);
/** `#1#2`: two references without a space between them. */
const CHAIN = /([#!]\d{1,10})(?=[#!]\d)/gu;
const BRACKET_REF = new RegExp(
  `\\[(work_item|issue|merge_request)\\s*:\\s*(?:(${PROJECT})/)?(\\d{1,10})\\]`,
  "giu",
);
const AZURE_REF = /(^|[^A-Za-z0-9])AB#(\d{1,10})(?![A-Za-z0-9])/giu;
const GH_REF = /(^|[^A-Za-z0-9])GH-(\d{1,10})(?![A-Za-z0-9])/giu;
const HASH_REF = /(^|[^A-Za-z0-9#])#(\d{1,10})(?![A-Za-z0-9])/gu;
const BANG_REF = /(^|[^A-Za-z0-9!])!(\d{1,10})(?![A-Za-z0-9])/gu;

function kindOf(marker: string): string {
  const word = marker.toLowerCase();
  if (word.includes("work")) return "work item";
  if (word.includes("merge")) return "merge request";
  if (word.includes("pull")) return "pull request";
  return "issue";
}

function stripTail(raw: string): { readonly url: string; readonly tail: string } {
  let url = raw;
  let tail = "";
  while (url.length > 0 && /[.,;:!?]/u.test(url[url.length - 1] ?? "")) {
    tail = (url[url.length - 1] ?? "") + tail;
    url = url.slice(0, -1);
  }
  return { url, tail };
}

function defuseUrls(text: string): string {
  URL_RE.lastIndex = 0;
  return text.replace(URL_RE, (raw) => {
    const { url, tail } = stripTail(raw);
    const found = MARKER.exec(url);
    if (found?.[1] === undefined) return raw;
    return `${kindOf(found[0])} ${found[1]}${tail}`;
  });
}

function defuseTrackerPaths(text: string): string {
  TRACKER_PATH.lastIndex = 0;
  return text.replace(TRACKER_PATH, (_match, prefix: string, marker: string, num: string) => {
    return `${prefix}${kindOf(marker)} ${num}`;
  });
}

function defuseProjectRefs(text: string): string {
  PROJECT_REF.lastIndex = 0;
  return text.replace(
    PROJECT_REF,
    (_match, prefix: string, slash: string, project: string, mark: string, num: string) => {
      const kind = mark === "!" ? "merge request" : "issue";
      return `${prefix}${kind} ${num} in ${slash}${project}`;
    },
  );
}

function defuseBrackets(text: string): string {
  BRACKET_REF.lastIndex = 0;
  return text.replace(
    BRACKET_REF,
    (_match, marker: string, project: string | undefined, num: string) =>
      `${kindOf(marker)} ${num}${project === undefined ? "" : ` in ${project}`}`,
  );
}

function defuseAzure(text: string): string {
  AZURE_REF.lastIndex = 0;
  return text.replace(
    AZURE_REF,
    (_match, prefix: string, num: string) => `${prefix}work item ${num}`,
  );
}

function defuseGh(text: string): string {
  GH_REF.lastIndex = 0;
  return text.replace(GH_REF, (_match, prefix: string, num: string) => `${prefix}issue ${num}`);
}

function defuseHashes(text: string): string {
  HASH_REF.lastIndex = 0;
  return text.replace(HASH_REF, (_match, prefix: string, num: string, offset: number) => {
    const hashAt = offset + prefix.length;
    const before = text.slice(0, hashAt);
    if (/(?:^|[^A-Za-z])issues?\s*$/iu.test(before)) return `${prefix}${num}`;
    return `${prefix}issue ${num}`;
  });
}

function defuseBangs(text: string): string {
  BANG_REF.lastIndex = 0;
  return text.replace(BANG_REF, (_match, prefix: string, num: string) => {
    return `${prefix}merge request ${num}`;
  });
}

/**
 * Rewrites every host reference in `text` to plain words.
 *
 * Invariant: a second call returns the same string. Line endings (`\n`,
 * `\r\n` and `\r`) are not changed.
 */
export function defuseReferences(text: string): string {
  const plain = defuseBrackets(defuseTrackerPaths(defuseUrls(text))).replace(CHAIN, "$1 ");
  // AB#12 and GH-12 come first: `AB` would otherwise be read as a project.
  return defuseBangs(defuseHashes(defuseProjectRefs(defuseGh(defuseAzure(plain)))));
}
