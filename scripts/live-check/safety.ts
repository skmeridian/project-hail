/**
 * What must hold before the live check touches a repository. Pure: it judges
 * facts that were read elsewhere, so every refusal has a test without a network.
 */
import { splitGitHubSlug } from "../../src/forge/github/auth.js";

/** The variable in which the name of the repository is typed a second time. */
export const REPOSITORY_VARIABLE = "HAIL_LIVE_CHECK_REPOSITORY";
/** The variable that holds the numeric id of the GitHub App. */
export const APP_ID_VARIABLE = "HAIL_LIVE_CHECK_APP_ID";
/** The variable that names the file with the private key of the App. */
export const KEY_FILE_VARIABLE = "HAIL_LIVE_CHECK_APP_KEY_FILE";

/** The variable that must say `yes` beside `--write` or `--clean`. */
export const WRITE_VARIABLE = "HAIL_LIVE_CHECK_WRITE";

/** How the name of every test repository ends. */
export const NAME_ENDING = "-testbed";
/** The file on the default branch that says the repository was made for this. */
export const MARKER_PATH = ".hail-testbed";
/** How the name of every branch, and the path of every file, the tool makes begins. */
export const OWN_PREFIX = "live-check/";
/** How the title of every pull request the tool opens begins. */
export const OWN_TITLE = "Live check:";
/** The one branch a person makes and protects. It stays after a run. */
export const RULES_BRANCH = "live-check-rules";
/** The one check that branch requires. The tool reports it for the queue's commit. */
export const RULES_CHECK = "live-check";
/**
 * The one file a queue merge puts on {@link RULES_BRANCH}. Each run replaces
 * its line. The path is under {@link OWN_PREFIX}, which is what the rules allow.
 */
export const QUEUE_FILE = `${OWN_PREFIX}queue.txt`;

/** A branch GitHub's merge queue makes for {@link RULES_BRANCH}. It is not the tool's. */
const QUEUE_REF = new RegExp(
  `^gh-readonly-queue/${RULES_BRANCH}/pr-[0-9]+-(?:[0-9a-f]{40}|[0-9a-f]{64})$`,
  "u",
);

/** Whether a branch is the queue's own temporary branch for the prepared base. */
export function isQueueRef(name: string): boolean {
  return QUEUE_REF.test(name);
}

/** What the command line and the environment say, once they agree. */
export interface Request {
  readonly slug: string;
  /** `read` changes nothing, `write` tries the writes and cleans up, `clean` only cleans up. */
  readonly mode: "read" | "write" | "clean";
  readonly appId: number;
  readonly keyFile: string;
}

/**
 * Reads the request. Nothing is contacted before it is complete.
 *
 * Invariants: the repository is named twice, as the argument and in the
 * environment, and both are the same to the letter; its name ends in
 * `-testbed`. Anything but reading needs its own argument and its own
 * variable. A refusal names the setting and never repeats its value.
 */
export function readRequest(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Request | { readonly refused: string } {
  const [slug, option, ...rest] = argv;
  const mode =
    option === undefined
      ? "read"
      : option === "--write"
        ? "write"
        : option === "--clean"
          ? "clean"
          : null;
  if (slug === undefined || slug.startsWith("-") || mode === null || rest.length > 0) {
    return {
      refused: "give the repository, as owner/name, and at most one of --write and --clean",
    };
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(slug)) {
    return { refused: "the repository is not written as owner/name" };
  }
  if (!splitGitHubSlug(slug).name.endsWith(NAME_ENDING)) {
    return { refused: `the name of the repository does not end in ${NAME_ENDING}` };
  }
  const typed = env[REPOSITORY_VARIABLE] ?? "";
  if (typed === "") return { refused: `${REPOSITORY_VARIABLE} is not set` };
  if (typed !== slug) return { refused: `${REPOSITORY_VARIABLE} names another repository` };
  const appId = env[APP_ID_VARIABLE] ?? "";
  if (!/^[1-9][0-9]{0,14}$/u.test(appId)) {
    return { refused: `${APP_ID_VARIABLE} is not set to the numeric id of a GitHub App` };
  }
  const keyFile = env[KEY_FILE_VARIABLE] ?? "";
  if (keyFile === "") return { refused: `${KEY_FILE_VARIABLE} is not set` };
  if (mode !== "read" && env[WRITE_VARIABLE] !== "yes") {
    return { refused: `${option ?? ""} also needs ${WRITE_VARIABLE} to say yes` };
  }
  return { slug, mode, appId: Number(appId), keyFile };
}

/** One issue or pull request, open or closed. */
export interface FoundItem {
  readonly title: string;
  readonly isPullRequest: boolean;
  /** The App that opened it, or null when the code host names none. */
  readonly appId: number | null;
  /** The account that opened it, or null when the code host names none. */
  readonly openerId: number | null;
}

/** Everything the repository holds, as far as the check looks. */
export interface Inventory {
  /** The name the code host itself gives; another one after a rename. */
  readonly slug: string;
  readonly id: number;
  readonly fork: boolean;
  readonly archived: boolean;
  readonly defaultBranch: string;
  /** The text of the marker file on the default branch, or null. */
  readonly marker: string | null;
  readonly branches: readonly string[];
  /** How many branches under {@link OWN_PREFIX} end in a commit that is not the App's. */
  readonly foreignTips: number;
  /** Paths of all files on the default branch. */
  readonly files: readonly string[];
  /** Paths of all files on {@link RULES_BRANCH}; empty without that branch. */
  readonly rulesFiles: readonly string[];
  readonly tags: number;
  readonly releases: number;
  readonly items: readonly FoundItem[];
  /** The account the App writes as, as the code host itself answers; null when it does not say. */
  readonly selfId: number | null;
}

/** The text a person puts into the marker file. It names the repository by id, so a copy or a renamed one does not pass. */
export function markerText(slug: string, id: number): string {
  return [
    "Hail live check: this repository was made for tests and holds nothing else.",
    `repository: ${slug}`,
    `id: ${String(id)}`,
    "",
  ].join("\n");
}

const lines = (text: string): string =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .join("\n")
    .trim();

/**
 * Whether the tool's own App wrote something. Either proof is enough: the
 * code host names the App, or the writer is the account the App writes as.
 * Both are ids from the code host; no name counts. An App that is named and
 * is another one settles it.
 */
export function isByApp(
  { appId: named, openerId }: Pick<FoundItem, "appId" | "openerId">,
  appId: number,
  selfId: number | null,
): boolean {
  return named === null ? selfId !== null && openerId === selfId : named === appId;
}

/** Whether a pull request is the tool's own: its App opened it, under one of its titles. */
export const isOwn = (item: FoundItem, appId: number, selfId: number | null): boolean =>
  item.isPullRequest && item.title.startsWith(OWN_TITLE) && isByApp(item, appId, selfId);

/**
 * Says why the repository may not be used; empty when it may.
 *
 * Invariant: whatever the tool did not make refuses, also when it is closed.
 * Reasons carry counts, never a name or a text from the repository.
 */
export function refusals(found: Inventory, asked: Pick<Request, "slug" | "appId">): string[] {
  const said: string[] = [];
  const foreign = (count: number, what: string): void => {
    if (count > 0) said.push(`it holds ${String(count)} ${what} that this tool did not make`);
  };
  if (found.slug.toLowerCase() !== asked.slug.toLowerCase()) {
    said.push("the code host knows it by another name, so it was renamed or moved");
  }
  if (found.fork) said.push("it is a fork");
  if (found.archived) said.push("it is archived");
  if (found.marker === null) {
    said.push(`the default branch has no file ${MARKER_PATH}`);
  } else if (lines(found.marker) !== lines(markerText(asked.slug, found.id))) {
    said.push(`the file ${MARKER_PATH} is about another repository or has another text`);
  }
  if (found.defaultBranch.startsWith(OWN_PREFIX) || found.defaultBranch === RULES_BRANCH) {
    said.push("its default branch has a name that this tool uses for its own branches");
  }
  const own = (path: string): boolean => path === MARKER_PATH || path.startsWith(OWN_PREFIX);
  foreign(
    found.branches.filter(
      (name) =>
        name !== found.defaultBranch &&
        name !== RULES_BRANCH &&
        !name.startsWith(OWN_PREFIX) &&
        !isQueueRef(name),
    ).length,
    "branch(es)",
  );
  foreign(found.foreignTips, `last commit(s) of branches under ${OWN_PREFIX}`);
  foreign(
    found.files.filter((path) => path !== MARKER_PATH).length,
    "file(s) on its default branch",
  );
  foreign(found.rulesFiles.filter((path) => !own(path)).length, `file(s) on ${RULES_BRANCH}`);
  foreign(found.tags, "tag(s)");
  foreign(found.releases, "release(s)");
  foreign(
    found.items.filter((item) => !isOwn(item, asked.appId, found.selfId)).length,
    "issue(s) or pull request(s)",
  );
  return said;
}
