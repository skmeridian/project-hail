import { HostError, RateLimited, isHostError } from "../types.js";
import type { IssueRef, IssueSource, RepoRef } from "../types.js";
import type { IssueCommentView, IssuePage, IssueRead, IssueSummary, IssueView } from "../types.js";
import type { BodyEditPage, Known, LabelTouch, TextTouch } from "../types.js";
import type { IssueListQuery, IssueReadOptions } from "../types.js";
import { known, unread } from "../types.js";
import { parseLinkHeader } from "../pagination.js";
import { ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";

/**
 * GitHub issue reads for a future builder. The open-issue list and the comment
 * list are one page. The filtered label and title timeline is read to the end, up to a bound; a timeline
 * that stops early leaves the title renames, the title editor and the label
 * appliers unread. The body editor, one page of body edits, and the
 * editors of the comments that were read come from one GraphQL query. An issue nobody
 * edited is its author, at creation. "Blocked by" stays unread: nothing here
 * states it.
 *
 * `GET /repos/{owner}/{repo}/issues` also returns pull requests; they are left out.
 * A rate limit or a transient GraphQL failure fails the read. Any other
 * GraphQL failure leaves the editors or filtered timeline unread.
 */

const WHAT = "GitHub issue";
const TIMELINE_PAGE = 100;
/** Timeline pages. A further page leaves the renames unread rather than throwing. */
export const TIMELINE_PAGES = 10;
const BODY_EDITS = 100;
const COMMENT_TEXT_LIMIT = 4_000;
const DEFAULT_COMMENTS = 30;
const PAGE_NUMBER = /^[1-9][0-9]{0,5}$/u;

interface Mark {
  readonly event: string;
  readonly at: string | null;
  readonly actorId: string | null;
  readonly label: string | null;
  /** A labeled or unlabeled event whose label name could not be read. */
  readonly blind: boolean;
}

function fail(expected: string): never {
  throw new HostError("validation", `${WHAT}: expected ${expected}`);
}

function bound(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > TIMELINE_PAGE) {
    fail("a page size from 1 to 100");
  }
  return limit;
}

function pageNumber(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (!PAGE_NUMBER.test(cursor)) fail("a page cursor that is a page number");
  return cursor;
}

function labelName(label: string): string {
  if (label.trim() === "" || label.includes(",") || /[\r\n]/u.test(label)) {
    fail("one label name, without a comma");
  }
  return label;
}

function issueNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1 || number > 2_147_483_647) {
    fail("a positive issue number");
  }
  return number;
}

/** No header: the host said this is the last page. An unreadable header is unread, not "no next". */
export function nextCursor(header: string | undefined, origin: string): Known<string | null> {
  if (header === undefined || header.trim() === "") return known(null);
  const links = parseLinkHeader(header);
  if (Object.keys(links).length === 0) return unread();
  const next = links["next"];
  if (next === undefined) return known(null);
  try {
    const url = new URL(next);
    const page = url.searchParams.get("page");
    if (url.origin !== origin || page === null || !PAGE_NUMBER.test(page)) return unread();
    return known(page);
  } catch {
    return unread();
  }
}

function linkOf(headers: Readonly<Record<string, string>>): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "link") return value;
  }
  return undefined;
}

function stamp(record: JsonRecord, key: string): string | null {
  if (!(key in record) || record[key] === null) return null;
  const value = record[key];
  if (typeof value !== "string" || value === "") fail(`a string at "${key}"`);
  return value;
}

function account(record: JsonRecord, key: "user" | "actor"): Known<string> {
  if (!(key in record) || record[key] === null) return unread();
  const value = record[key];
  if (!isRecord(value)) fail(`an object or null at "${key}"`);
  if (!("id" in value) || value["id"] === null) return unread();
  const id = value["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    fail(`an integer at "${key}.id"`);
  }
  return known(String(id));
}

/** A comment's null user is GitHub's deleted account, not a failed issue read. */
function commentAccount(record: JsonRecord): Known<string | null> {
  if (!("user" in record)) return unread();
  if (record["user"] === null) return known(null);
  const user = record["user"];
  if (!isRecord(user)) fail('an object or null at "user"');
  if (user["login"] === "ghost") return known(null);
  const id = user["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return unread();
  return known(String(id));
}

function bodyOf(record: JsonRecord): Known<string> {
  if (!("body" in record)) return unread();
  const body = record["body"];
  if (body === null) return known("");
  if (typeof body === "string") return known(body);
  fail('a string or null at "body"');
}

function labelsOf(record: JsonRecord): Known<readonly string[]> {
  if (!("labels" in record)) return unread();
  const labels = record["labels"];
  if (!Array.isArray(labels)) fail('an array at "labels"');
  const names: string[] = [];
  for (const label of labels) {
    if (!isRecord(label) || typeof label["name"] !== "string" || label["name"] === "") {
      return unread();
    }
    names.push(label["name"]);
  }
  return known(names);
}

function stateOf(record: JsonRecord): "open" | "closed" {
  const state = record["state"];
  if (state !== "open" && state !== "closed") fail('"open" or "closed" at "state"');
  return state;
}

function summaryOf(record: JsonRecord, repoId: string | null): IssueSummary {
  const number = record["number"];
  const title = record["title"];
  const updatedAt = stamp(record, "updated_at");
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    fail('an integer at "number"');
  }
  if (typeof title !== "string") fail('a string at "title"');
  return {
    repoId,
    number,
    title,
    ...(updatedAt === null ? {} : { updatedAt }),
    body: bodyOf(record),
    state: stateOf(record),
    labels: labelsOf(record),
  };
}

function millis(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function titleTouch(
  author: Known<string>,
  created: Known<string>,
  events: readonly Mark[],
  complete: boolean,
): TextTouch {
  const none: TextTouch = { editorId: unread(), at: unread() };
  if (!complete) return none;
  let best: { at: number; id: string | null; iso: string } | null = null;
  for (const event of events) {
    if (event.event !== "renamed") continue;
    const at = millis(event.at);
    if (at === null || event.at === null) return none;
    if (best !== null && at === best.at && event.actorId !== best.id) return none;
    if (best === null || at >= best.at) best = { at, id: event.actorId, iso: event.at };
  }
  if (best === null) return { editorId: author, at: created };
  return {
    editorId: best.id === null ? unread() : known(best.id),
    at: known(best.iso),
  };
}

function applied(
  labels: Known<readonly string[]>,
  events: readonly Mark[],
  complete: boolean,
): Known<readonly LabelTouch[]> {
  if (!complete || !labels.known || events.some((event) => event.blind)) return unread();
  const touches: LabelTouch[] = [];
  for (const label of labels.value) {
    let labeled: { at: number; id: string | null; iso: string } | null = null;
    let unlabeled = -1;
    let unsure = false;
    for (const event of events) {
      if (event.label !== label || (event.event !== "labeled" && event.event !== "unlabeled")) {
        continue;
      }
      const at = millis(event.at);
      if (at === null || event.at === null) {
        unsure = true;
        break;
      }
      if (event.event === "labeled" && (labeled === null || at >= labeled.at)) {
        labeled = { at, id: event.actorId, iso: event.at };
      }
      if (event.event === "unlabeled" && at >= unlabeled) unlabeled = at;
    }
    if (unsure || labeled === null || labeled.at <= unlabeled) {
      touches.push({ label, accountId: unread(), at: unread() });
    } else {
      touches.push({
        label,
        accountId: labeled.id === null ? unread() : known(labeled.id),
        at: known(labeled.iso),
      });
    }
  }
  return known(touches);
}

/** Every rename. Unread unless the timeline was read to the end. */
function renamesOf(events: readonly Mark[], done: boolean): Known<readonly TextTouch[]> {
  if (!done) return unread();
  const renames: TextTouch[] = [];
  for (const event of events) {
    if (event.event !== "renamed") continue;
    renames.push({
      editorId: event.actorId === null ? unread() : known(event.actorId),
      at: event.at === null ? unread() : known(event.at),
    });
  }
  return known(renames);
}

function commentsOf(items: readonly unknown[]): IssueCommentView[] {
  return items.map((item) => {
    if (!isRecord(item)) fail("a comment object");
    const id = item["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) fail('an integer at "id"');
    const created = stamp(item, "created_at");
    const updated = stamp(item, "updated_at");
    const body = bodyOf(item);
    const edited: Known<boolean> =
      created === null || updated === null ? unread() : known(created !== updated);
    return {
      id: String(id),
      authorId: commentAccount(item),
      edited,
      editorId: unread(),
      editedAt: edited.known && edited.value && updated !== null ? known(updated) : unread(),
      createdAt: created === null ? unread() : known(created),
      text: body.known
        ? known({
            value: body.value.slice(0, COMMENT_TEXT_LIMIT),
            truncated: body.value.length > COMMENT_TEXT_LIMIT,
          })
        : unread(),
      minimized: unread(),
    };
  });
}

function asList(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) fail(what);
  return value;
}

const UNREAD_TOUCH: TextTouch = { editorId: unread(), at: unread() };

const EDITORS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $comments: [ID!]!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      lastEditedAt
      author { ${ACTOR_FIELDS} }
      editor { ${ACTOR_FIELDS} }
      userContentEdits(first: ${String(BODY_EDITS)}) {
        pageInfo { hasNextPage }
        nodes {
          editedAt
          editor { ${ACTOR_FIELDS} }
        }
      }
    }
  }
  nodes(ids: $comments) {
    ... on IssueComment {
      fullDatabaseId
      databaseId
      lastEditedAt
      isMinimized
      author { ${ACTOR_FIELDS} }
      editor { ${ACTOR_FIELDS} }
    }
  }
}`;

const TIMELINE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      timelineItems(first: ${String(TIMELINE_PAGE)}, after: $after, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on LabeledEvent { createdAt actor { ${ACTOR_FIELDS} } label { name } }
          ... on UnlabeledEvent { createdAt actor { ${ACTOR_FIELDS} } label { name } }
          ... on RenamedTitleEvent { createdAt actor { ${ACTOR_FIELDS} } }
        }
      }
    }
  }
}`;

interface TimelinePage {
  readonly marks: readonly Mark[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

function timelinePage(data: JsonRecord): TimelinePage | null {
  const connection = timelineConnection(data);
  if (!isRecord(connection)) return null;
  const pageInfo = connection["pageInfo"];
  const nodes = connection["nodes"];
  if (
    !isRecord(pageInfo) ||
    typeof pageInfo["hasNextPage"] !== "boolean" ||
    (pageInfo["endCursor"] !== null && typeof pageInfo["endCursor"] !== "string") ||
    !Array.isArray(nodes)
  ) {
    return null;
  }
  const parsed = timelineMarks(nodes);
  if (parsed === null) return null;
  return {
    marks: parsed,
    hasNextPage: pageInfo["hasNextPage"],
    endCursor: pageInfo["endCursor"],
  };
}

function timelineConnection(data: JsonRecord): unknown {
  const repository = data["repository"];
  if (!isRecord(repository)) return null;
  const issue = repository["issue"];
  if (!isRecord(issue)) return null;
  return issue["timelineItems"];
}

function timelineMarks(nodes: readonly unknown[]): Mark[] | null {
  const events: Mark[] = [];
  for (const node of nodes) {
    if (!isRecord(node)) return null;
    const typename = node["__typename"];
    const event =
      typename === "LabeledEvent"
        ? "labeled"
        : typename === "UnlabeledEvent"
          ? "unlabeled"
          : typename === "RenamedTitleEvent"
            ? "renamed"
            : null;
    const at = node["createdAt"];
    if (event === null || typeof at !== "string") return null;
    const actor = node["actor"];
    const actorId = accountId(actor);
    let label: string | null = null;
    let blind = false;
    if (event === "labeled" || event === "unlabeled") {
      const labelNode = node["label"];
      if (
        !isRecord(labelNode) ||
        typeof labelNode["name"] !== "string" ||
        labelNode["name"] === ""
      ) {
        blind = true;
      } else {
        label = labelNode["name"];
      }
    }
    events.push({ event, at, actorId, label, blind });
  }
  return events;
}

interface CommentEdit {
  readonly id: string;
  readonly edited: boolean;
  readonly authorId: Known<string | null>;
  readonly editorId: Known<string | null>;
  readonly editedAt: string | null;
  readonly minimized: Known<boolean>;
}

/** Null is the host's answer for a deleted account. Any other shape without an id is unread. */
function commentActor(value: unknown): Known<string | null> {
  if (value === null || (isRecord(value) && value["login"] === "ghost")) return known(null);
  const id = accountId(value);
  return id === null ? unread() : known(id);
}

interface ParsedEditors {
  readonly issue: JsonRecord;
  readonly comments: readonly CommentEdit[];
}

/** A User or Bot account id. Anyone else, a ghost, or a missing id is null. */
function accountId(node: unknown): string | null {
  if (!isRecord(node)) return null;
  const kind = node["__typename"];
  if (kind !== "User" && kind !== "Bot") return null;
  const login = node["login"];
  const id = node["databaseId"];
  if (typeof login !== "string" || login === "") return null;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  return graphqlActor(node)?.id ?? null;
}

function commentDatabaseId(node: JsonRecord): string | null {
  const full = node["fullDatabaseId"];
  if (typeof full === "string" && /^[0-9]+$/u.test(full)) return full;
  const id = node["databaseId"];
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
  return null;
}

function parseCommentEdits(data: JsonRecord): readonly CommentEdit[] {
  const nodes = data["nodes"];
  if (!Array.isArray(nodes)) {
    throw new HostError("validation", `${WHAT}: expected comment editors`);
  }
  // A comment that was deleted meanwhile is null. It stays as the list read it.
  return nodes
    .filter((node) => node !== null)
    .map((node: unknown) => {
      if (!isRecord(node)) throw new HostError("validation", `${WHAT}: expected a comment`);
      const id = commentDatabaseId(node);
      if (id === null) throw new HostError("validation", `${WHAT}: expected a comment id`);
      const editedAt = node["lastEditedAt"];
      const editor = node["editor"];
      const hidden = node["isMinimized"];
      const minimized: Known<boolean> = typeof hidden === "boolean" ? known(hidden) : unread();
      if (editedAt === null && (editor === null || editor === undefined)) {
        return {
          id,
          edited: false,
          authorId: commentActor(node["author"]),
          editorId: unread(),
          ...{ editedAt: null, minimized },
        };
      }
      if (typeof editedAt !== "string" || editedAt === "") {
        throw new HostError("validation", `${WHAT}: expected an edit time`);
      }
      return {
        id,
        edited: true,
        authorId: commentActor(node["author"]),
        editorId: commentActor(editor),
        ...{ editedAt, minimized },
      };
    });
}

function parseEditors(data: JsonRecord): ParsedEditors | null {
  const repository = data["repository"];
  if (repository === null || repository === undefined) return null;
  if (!isRecord(repository)) throw new HostError("validation", `${WHAT}: expected a repository`);
  const issue = repository["issue"];
  if (issue === null || issue === undefined) return null;
  if (!isRecord(issue)) throw new HostError("validation", `${WHAT}: expected an issue`);
  return { issue, comments: parseCommentEdits(data) };
}

/**
 * Nobody edited the body when both the edit time and the editor are null.
 * The author is the GraphQL account, or the REST account when GraphQL names
 * none. The two ids disagreeing is unread. A later edit uses `editor`.
 */
function bodyTouchFrom(
  issue: JsonRecord,
  restAuthor: Known<string>,
  created: string | null,
): TextTouch {
  if (!("lastEditedAt" in issue) || !("author" in issue) || !("editor" in issue))
    return UNREAD_TOUCH;
  const editedAt = issue["lastEditedAt"];
  const editor = issue["editor"];
  const at = created === null ? unread() : known(created);
  if (editedAt === null && editor === null) {
    const gql = accountId(issue["author"]);
    const rest = restAuthor.known ? restAuthor.value : null;
    if (gql !== null && rest !== null && gql !== rest) return { editorId: unread(), at };
    const id = gql ?? rest;
    return { editorId: id === null ? unread() : known(id), at };
  }
  if (typeof editedAt === "string" && editedAt !== "") {
    const id = accountId(editor);
    return { editorId: id === null ? unread() : known(id), at: known(editedAt) };
  }
  return UNREAD_TOUCH;
}

/**
 * One page of body edits. The field being absent is unread, not an empty
 * history. A page that does not parse is unread too, and does not fail the read.
 */
function bodyEditsFrom(issue: JsonRecord): Known<BodyEditPage> {
  if (!("userContentEdits" in issue)) return unread();
  const history = issue["userContentEdits"];
  if (!isRecord(history)) return unread();
  const pageInfo = history["pageInfo"];
  if (!isRecord(pageInfo) || typeof pageInfo["hasNextPage"] !== "boolean") return unread();
  const nodes = history["nodes"];
  if (!Array.isArray(nodes) || nodes.length > BODY_EDITS) return unread();
  const edits: TextTouch[] = [];
  for (const node of nodes) {
    if (!isRecord(node)) return unread();
    const editedAt = node["editedAt"];
    const id = accountId(node["editor"]);
    edits.push({
      editorId: id === null ? unread() : known(id),
      at: typeof editedAt === "string" && editedAt !== "" ? known(editedAt) : unread(),
    });
  }
  const lastEditedAt = issue["lastEditedAt"];
  return known({
    edits,
    complete: pageInfo["hasNextPage"] === false,
    lastEditedAt: typeof lastEditedAt === "string" ? lastEditedAt : null,
  });
}

function withEditors(
  comments: readonly IssueCommentView[],
  edits: readonly CommentEdit[],
): IssueCommentView[] {
  const byId = new Map(edits.map((edit) => [edit.id, edit]));
  return comments.map((comment) => {
    const edit = byId.get(comment.id);
    if (edit === undefined) return comment;
    if (!edit.edited) {
      return {
        ...comment,
        minimized: edit.minimized,
        edited: known(false),
        editorId: edit.authorId,
        editedAt: unread(),
      };
    }
    return {
      ...comment,
      minimized: edit.minimized,
      edited: known(true),
      editorId: edit.editorId,
      editedAt: edit.editedAt === null ? unread() : known(edit.editedAt),
    };
  });
}

interface Page {
  readonly body: unknown;
  readonly next: Known<string | null>;
}

/** The GitHub `IssueSource`. Reads go through the host's read transport. */
export function createGitHubIssueSource(api: GitHubApi): IssueSource {
  const origin = new URL(api.apiUrl).origin;

  async function one(
    repo: RepoRef,
    path: string,
    query?: Record<string, string | number>,
  ): Promise<Page> {
    const response = await api.rest({
      method: "GET",
      path,
      repo,
      ...(query === undefined ? {} : { query }),
    });
    if (response.json === undefined) {
      throw new HostError("transient", `${WHAT}: ${path} answered without JSON`);
    }
    return { body: response.json, next: nextCursor(linkOf(response.headers), origin) };
  }

  return {
    async listOpen(repo: RepoRef, query: IssueListQuery): Promise<IssuePage> {
      const limit = bound(query.limit);
      const cursor = pageNumber(query.cursor);
      const page = await one(repo, `${repoPath(repo)}/issues`, {
        state: "open",
        labels: labelName(query.label),
        per_page: limit,
        ...(cursor === undefined ? {} : { page: cursor }),
      });
      const issues: IssueSummary[] = [];
      let unreadable = 0;
      for (const item of asList(page.body, "a list")) {
        if (isRecord(item) && item["pull_request"] !== undefined && item["pull_request"] !== null) {
          continue;
        }
        try {
          if (!isRecord(item)) fail("an issue object");
          issues.push(summaryOf(item, repo.id ?? null));
        } catch (error) {
          // One strange issue does not hide the others. The caller knows that the list has a gap.
          if (!isHostError(error)) throw error;
          unreadable += 1;
        }
      }
      return { issues, next: page.next, unreadable };
    },

    async read(issue: IssueRef, options: IssueReadOptions = {}): Promise<IssueRead> {
      const number = issueNumber(issue.number);
      const limit = bound(options.commentLimit ?? DEFAULT_COMMENTS);
      const cursor = pageNumber(options.commentCursor);
      const path = `${repoPath(issue.repo)}/issues/${String(number)}`;
      let issuePage: Page;
      try {
        issuePage = await one(issue.repo, path);
      } catch (err) {
        if (isHostError(err, "not_found")) return { kind: "absent" };
        throw err;
      }
      if (!isRecord(issuePage.body)) fail("an object");
      if (issuePage.body["pull_request"] !== undefined && issuePage.body["pull_request"] !== null) {
        return { kind: "pull" };
      }
      const events: Mark[] = [];
      let complete = false;
      let timelineTooLarge = false;
      let timelineCursor: string | null = null;
      const { owner, name } = ownerAndName(issue.repo);
      for (let page = 0; page < TIMELINE_PAGES; page += 1) {
        let timelineData: JsonRecord;
        try {
          timelineData = await api.graphql(
            TIMELINE_QUERY,
            { owner, name, number, after: timelineCursor },
            { repo: issue.repo },
          );
        } catch (err) {
          if (err instanceof RateLimited || isHostError(err, "transient")) throw err;
          if (!isHostError(err)) throw err;
          break;
        }
        const timeline = timelinePage(timelineData);
        if (timeline === null) break;
        events.push(...timeline.marks);
        if (!timeline.hasNextPage) {
          complete = true;
          break;
        }
        if (timeline.endCursor === null) break;
        timelineCursor = timeline.endCursor;
        if (page === TIMELINE_PAGES - 1) timelineTooLarge = true;
      }
      const comments = await one(issue.repo, `${path}/comments`, {
        per_page: limit,
        ...(cursor === undefined ? {} : { page: cursor }),
      });
      const commentItems = asList(comments.body, "a comment list");
      const commentNodes = commentItems.flatMap((item) => {
        const id = isRecord(item) ? item["node_id"] : undefined;
        return typeof id === "string" && id !== "" ? [id] : [];
      });
      const summary = summaryOf(issuePage.body, issue.repo.id ?? null);
      const created = stamp(issuePage.body, "created_at");
      const author = account(issuePage.body, "user");
      let editors: ParsedEditors | null = null;
      try {
        const data = await api.graphql(
          EDITORS_QUERY,
          { owner, name, number, comments: commentNodes },
          { repo: issue.repo, allowMissingCommentNodes: true },
        );
        editors = parseEditors(data);
      } catch (err) {
        if (err instanceof RateLimited || isHostError(err, "transient")) throw err;
        if (!isHostError(err)) throw err;
      }
      const restComments = commentsOf(commentItems);
      const view: IssueView = {
        ...summary,
        authorId: account(issuePage.body, "user"),
        titleTouch: titleTouch(
          author,
          created === null ? unread() : known(created),
          events,
          complete,
        ),
        bodyTouch: editors === null ? UNREAD_TOUCH : bodyTouchFrom(editors.issue, author, created),
        bodyEdits: editors === null ? unread() : bodyEditsFrom(editors.issue),
        titleRenames: renamesOf(events, complete),
        applied: applied(summary.labels, events, complete),
        comments: editors === null ? restComments : withEditors(restComments, editors.comments),
        commentsNext: comments.next,
        blockedBy: unread(),
        readReason: timelineTooLarge ? "timeline-too-large" : null,
      };
      return { kind: "issue", issue: view };
    },
  };
}
