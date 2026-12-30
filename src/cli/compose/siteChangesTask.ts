import { siteSetting } from "../../config/siteSettingList.js";
import type { HailConfig } from "../../config/types.js";
import type { Moved, PgSiteChangeStore } from "../../core/siteChanges.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { TickTask } from "../../core/types.js";
import type { ForgePermission, RepoRef } from "../../forge/types.js";
import { readMessage } from "../../web/changeMessage.js";
import { formatThreadKey } from "../../util/threadKey.js";
import type { ChangeMessage, OrderEntry } from "../../web/changeMessage.js";
import { judgeSiteMessage, revisionOf } from "./siteMessage.js";
import type { SiteRefusal } from "../../util/siteRefusal.js";

export const SITE_CHANGES_TASK_ID = "site.changes";
export const SITE_CHANGES_EVERY_MS = 60_000;
/** How many of them are settled in one run. */
const MOST = 20;
/** As many as can wait. One whose rights cannot be read must not hide the ones behind it. */
const MOST_READ = 200;

/** The configuration file as it is on disk now. */
export type SettingsFile = () => Promise<{ readonly raw: unknown; readonly config: HailConfig }>;

export interface SiteChangesTaskDeps {
  readonly file: SettingsFile;
  readonly store: Pick<PgSiteChangeStore, "waiting" | "apply" | "applyOrder" | "turnDown">;
  readonly tree: () => Promise<SiteTreeRead>;
  /** The id that a repository keeps when its name changes. Throws when nobody can say. */
  readonly repoIdOf: (repo: RepoRef) => Promise<string>;
  /** Asks for a look at the place of a pull request in the merge line. */
  readonly lookAgain: (threadKey: string, head: string) => Promise<void>;
  /** What an account may do in a repository, asked now. Throws when nobody can say. */
  readonly permissionOf: (repo: RepoRef, account: string) => Promise<ForgePermission>;
}

/**
 * Follows the changes that people made on the website, oldest first. Each is
 * judged against the changes as the one before it left them. One whose rights
 * cannot be read waits, without holding the others, until it is too old.
 */
export function createSiteChangesTask({
  file: readFile,
  store,
  tree: readTree,
  repoIdOf,
  lookAgain,
  permissionOf,
}: SiteChangesTaskDeps): TickTask {
  return {
    id: SITE_CHANGES_TASK_ID,
    needs: [],
    async run({ clock, log, signal }) {
      const rows = await store.waiting(MOST_READ);
      if (rows.length === 0) return { summary: "no change from the website waits" };
      let file;
      try {
        file = await readFile();
      } catch (error) {
        // Its message can hold a line of the file.
        log.event("site.change.file-unreadable", { error: nameOf(error) });
        return { summary: "the configuration file cannot be used", counts: { failed: 1 } };
      }
      const { raw, config } = file;
      const keys = config.website?.changes?.public_keys ?? [];
      const sites = [
        ...(config.website?.push === undefined ? [] : [new URL(config.website.push.url).origin]),
        ...(config.website?.local === undefined ? [] : [config.website.local.origin]),
      ];
      const ids = new Map<string, string>();
      const asked = new Map<string, Promise<ForgePermission | "unread">>();
      const ask = (slug: string, account: string): Promise<ForgePermission | "unread"> => {
        const key = JSON.stringify([slug, account]);
        const answer =
          asked.get(key) ??
          permissionOf(refOf(config, slug), account).catch((error: unknown) => {
            log.event("site.change.rights-unread", { error: nameOf(error) });
            return "unread" as const;
          });
        asked.set(key, answer);
        return answer;
      };

      /** Each one as it is kept: an issue under the id of its repository. Null: that could not be read now. */
      const placed = async (order: readonly OrderEntry[]): Promise<Moved[] | null> => {
        const moved: Moved[] = [];
        for (const { repo: slug, kind, number, seen, to } of order) {
          const repo = refOf(config, slug);
          const { forgeId } = repo;
          if (kind === "pull-request") {
            const other = forgeId === config.default_forge ? undefined : forgeId;
            moved.push({ threadKey: formatThreadKey(slug, number, other), seen, to });
            continue;
          }
          try {
            const repoId = ids.get(slug) ?? (await repoIdOf(repo));
            ids.set(slug, repoId);
            moved.push({ issue: { forge: forgeId, repoId, number }, seen, to });
          } catch (error) {
            log.event("site.change.repository-unread", { error: nameOf(error) });
            return null;
          }
        }
        return moved;
      };

      const counts = { applied: 0, refused: 0, waiting: 0 };
      for (const { id, raw: text, signature } of rows) {
        if (signal.aborted || counts.applied + counts.refused >= MOST) break;
        const now = clock.now();
        const read = readMessage(keys, text, signature, { sites, now });
        // Of a message that is not the website's own, nothing is told but that.
        const message = read.ok ? read.message : null;
        const tree = await readTree();
        const turnDown = async (reason: SiteRefusal): Promise<void> => {
          if (!(await store.turnDown(id, reason, message?.account ?? null))) return;
          counts.refused += 1;
          const about = { id, reason, revision: revisionOf(tree), paths: pathsOf(message) };
          log.event("site.change.refused", about);
        };
        if (!read.ok) {
          await turnDown(read.reason);
          continue;
        }
        const { account, revision } = read.message;
        const facts = { raw, file: config, tree, rowId: id, now };
        let ruling = judgeSiteMessage(read.message, { ...facts, rights: new Map() });
        if (ruling !== "wait" && "ask" in ruling) {
          const rights = new Map<string, ForgePermission | "unread">();
          for (const slug of ruling.ask) rights.set(slug, await ask(slug, account));
          ruling = judgeSiteMessage(read.message, { ...facts, rights });
        }
        if (ruling === "wait" || "ask" in ruling) counts.waiting += 1;
        else if ("refuse" in ruling) await turnDown(ruling.refuse);
        else if ("order" in ruling) {
          const moved = await placed(ruling.order);
          if (moved === null) {
            counts.waiting += 1;
            continue;
          }
          const done = await store.applyOrder(id, { account, moved });
          if (typeof done === "object") {
            counts.applied += 1;
            const items = ruling.order.map(({ repo, number }) => `${repo}#${String(number)}`);
            log.event("site.order.applied", { id, items });
            // Lost with a crash here, each of them looks again by itself when its wait is over.
            for (const { threadKey, head } of done.wake) await lookAgain(threadKey, head);
          } else if (done !== "settled") await turnDown(done);
        } else {
          const applied = await store.apply(id, { revision, account, changes: ruling.apply });
          if (applied === "changed-meanwhile") await turnDown(applied);
          else if (applied !== "settled") {
            counts.applied += 1;
            const about = { id, revision: applied, paths: pathsOf(message) };
            log.event("site.change.applied", about);
          }
        }
      }
      return { summary: "changes from the website looked at", counts };
    },
  };
}

const refOf = ({ repos, default_forge }: HailConfig, slug: string): RepoRef => ({
  forgeId: repos[slug]?.forge ?? default_forge,
  slug,
});

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/** Only paths of the closed list: the rest of a message is text from outside. */
const pathsOf = (message: ChangeMessage | null): string[] =>
  [...new Set(message?.set?.map(({ path }) => path) ?? [])]
    .filter((path) => siteSetting(path) !== undefined)
    .sort();
