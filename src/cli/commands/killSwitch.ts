import { RUNTIME_KEY_KILL_SWITCH, killSwitchOn, setKillSwitch } from "../../core/killSwitch.js";
import { PgRuntimeConfigStore } from "../../core/runtimeConfig.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../pipeline/handlers/common.js";
import { MENTION_EFFECT } from "../../pipeline/handlers/postNotice.js";
import type { FlagSpec } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, actorOf, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

const BY: FlagSpec = {
  name: "by",
  kind: "value",
  placeholder: "<name>",
  help: "Who changes it, for the audit table. Omitted: the operating system's user name",
};

/** `hail kill-switch status`: whether all merging is stopped, and since when. Changes nothing. */
export const killSwitchStatusCommand: Command = {
  path: ["kill-switch", "status"],
  summary: `Say whether all merging is stopped (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [SCHEMA],
  run: (context, args) =>
    withDb(context, args, "kill-switch status", async (db) => {
      const store = new PgRuntimeConfigStore(db);
      const on = await killSwitchOn(store);
      const last = (await store.audit(RUNTIME_KEY_KILL_SWITCH, 1))[0];
      const since = last === undefined ? "" : `, last changed ${last.at.toISOString()}`;
      context.stdout(`kill switch ${on ? "on: nothing is merged" : "off"}${since}\n`);
      return EXIT_OK;
    }),
};

/**
 * `hail kill-switch on` and `hail kill-switch off`.
 *
 * Exit codes: 0 when the switch now stands as asked, also when it did
 * before (then no change is recorded); 1 when the database failed; 2 when
 * nobody is named.
 *
 * Invariant: every change is stored with who made it, in one transaction.
 * The name is not printed.
 */
function change(on: boolean): Command {
  const word = on ? "on" : "off";
  return {
    path: ["kill-switch", word],
    summary: `${on ? "Stop all merging" : "Allow merging again"} (reads ${ENV_DATABASE_URL})`,
    positionals: [],
    flags: [BY, SCHEMA],
    run: async (context, args) => {
      const actor = actorOf(context, args.flags["by"]);
      if (actor === null) {
        context.stderr("hail: say who changes it with --by <name>\n");
        return EXIT_USAGE;
      }
      return withDb(context, args, `kill-switch ${word}`, async (db) => {
        const { changed, woken } = await setKillSwitch(db, on, actor, {
          notice: NOTICE_EFFECT,
          terminal: TERMINAL_NOTICE_EFFECT,
          mention: MENTION_EFFECT,
        });
        const state = changed ? (on ? "on: nothing is merged" : "off") : `was already ${word}`;
        const due = on ? "" : `, ${String(woken)} waiting merge(s) due now`;
        context.stdout(`kill switch ${state}${due}\n`);
        return EXIT_OK;
      });
    },
  };
}

export const killSwitchOnCommand: Command = change(true);
export const killSwitchOffCommand: Command = change(false);
