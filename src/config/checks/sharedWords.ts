import { formatPath, type ConfigIssue } from "../errors.js";
import { commands, consent } from "../schema/policy.js";
import type { HailConfig, RepoConfig } from "../types.js";

const USUAL_WORDS: Readonly<Record<string, string | boolean>> = commands.parse({});
/** The label and the words of consent. The mode is not a word. */
const USUAL_CONSENT: Readonly<Record<string, unknown>> = consent.parse({ mode: "auto" });

/** The settings of a repository that still have Hail's own default word, as `commands.fix`. */
function usualWords(repo: RepoConfig): string[] {
  const words = Object.entries(repo.commands)
    .filter(([name, word]) => typeof word === "string" && word === USUAL_WORDS[name])
    .map(([name]) => `commands.${name}`);
  // Elsewhere a shared `off` only stops both bots, which is the safe choice.
  const { mode } = repo.consent;
  const consents = Object.entries(repo.consent)
    .filter(([name, word]) => word === USUAL_CONSENT[name] && name !== "mode")
    .filter(([name]) => mode === "command" || name === "label")
    .map(([name]) => `consent.${name}`);
  return [...consents, ...words];
}

/** Whether the code host of a repository names other bots. Then a default word may be theirs too. */
export function hasForeignBots(config: HailConfig, repo: RepoConfig): boolean {
  return (config.forges[repo.forge]?.foreign_bots.length ?? 0) > 0;
}

/**
 * One note per repository that shares its code host with another bot and
 * keeps default words. The defaults are common words: if the other bot knows
 * one, a single comment or label commands both, and a word that the other
 * bot writes into a description is read by Hail.
 *
 * It cannot say which words the other bot knows, so it names every default.
 * That is also why it is a note: a dependency bot surely knows none of them.
 */
export function sharedWordNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo) => {
    if (repo.mode === "off" || !hasForeignBots(config, repo)) return [];
    const words = usualWords(repo);
    if (words.length === 0) return [];
    return [
      {
        path: formatPath(["repos", repo.slug]),
        message:
          `has the default word for ${words.join(", ")}, and foreign_bots names another bot. ` +
          "If that bot knows one of these words, one comment or label commands both. " +
          'Give Hail words of its own; docs/coexistence.md, "Beside another bot", shows them all',
      },
    ];
  });
}
