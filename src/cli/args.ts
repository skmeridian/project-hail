/**
 * A small argument parser with no dependencies. Pure: an argument array and a
 * command's declaration in, parsed values or one usage error out.
 *
 * Invariant: a usage error never repeats the VALUE of an option. Somebody who
 * mistypes `--tokn=<credential>` gets the option's name back and nothing
 * else, so a credential on the command line cannot reach a log through an
 * error message.
 */

/** One option a command accepts. */
export interface FlagSpec {
  /** The long name without dashes, such as `mode`. */
  readonly name: string;
  /** `boolean`: present or absent. `value`: takes one value, as `--name value` or `--name=value`. */
  readonly kind: "boolean" | "value";
  /** The only values accepted. Omitted: any non-empty text. */
  readonly choices?: readonly string[];
  /** Placeholder shown in help, such as `<file>`. Only for `value` flags. */
  readonly placeholder?: string;
  /** One line for the help text. */
  readonly help: string;
}

/** One positional argument a command accepts. */
export interface PositionalSpec {
  readonly name: string;
  readonly required: boolean;
  /** One line for the help text. */
  readonly help: string;
}

/** What a command accepts after its name. */
export interface ArgSpec {
  readonly flags: readonly FlagSpec[];
  readonly positionals: readonly PositionalSpec[];
}

/** Parsed arguments: flag values by name, positionals by name. */
export interface ParsedArgs {
  /** `true` for a boolean flag that was given; the text for a value flag. Absent when not given. */
  readonly flags: Readonly<Record<string, string | true>>;
  readonly positionals: Readonly<Record<string, string>>;
  /** True when `--help` or `-h` appeared; the other fields are then not validated. */
  readonly help: boolean;
}

/** The outcome of parsing: values, or the one-line reason the arguments are wrong. */
export type ParseResult =
  | { readonly ok: true; readonly args: ParsedArgs }
  | { readonly ok: false; readonly message: string };

const MAX_ECHO = 40;

/**
 * Makes user-supplied text safe to repeat in an error: JSON-quoted so control
 * characters cannot alter a terminal, and cut short so a pasted blob does not
 * flood it.
 */
export function quoteArg(text: string): string {
  return JSON.stringify(text.length > MAX_ECHO ? `${text.slice(0, MAX_ECHO)}…` : text);
}

/** The name part of an option token: `--mode=once` gives `--mode`. Never the value. */
function flagToken(token: string): string {
  const equals = token.indexOf("=");
  return equals === -1 ? token : token.slice(0, equals);
}

const fail = (message: string): ParseResult => ({ ok: false, message });

/**
 * Parses the arguments that follow a command's name.
 *
 * Rules: options may appear anywhere before a bare `--`; a value option
 * accepts `--name value` and `--name=value`; giving an option twice, leaving
 * out a value, an unknown option, a value outside `choices`, a missing
 * required positional and a surplus positional are all usage errors. There
 * are no short options except `-h`.
 */
export function parseArgs(spec: ArgSpec, argv: readonly string[]): ParseResult {
  const flags: Record<string, string | true> = {};
  const values: string[] = [];
  let help = false;
  let literal = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (literal || !token.startsWith("-") || token === "-") {
      values.push(token);
      continue;
    }
    if (token === "--") {
      literal = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (!token.startsWith("--")) return fail(`unknown option ${quoteArg(flagToken(token))}`);

    const shown = flagToken(token);
    const name = shown.slice(2);
    const flag = spec.flags.find((candidate) => candidate.name === name);
    if (flag === undefined) return fail(`unknown option ${quoteArg(shown)}`);
    if (Object.hasOwn(flags, name)) return fail(`option ${shown} was given more than once`);

    const inline = token.length > shown.length ? token.slice(shown.length + 1) : undefined;
    if (flag.kind === "boolean") {
      if (inline !== undefined) return fail(`option ${shown} takes no value`);
      flags[name] = true;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-")) {
        return fail(`option ${shown} needs a value`);
      }
      value = next;
      index += 1;
    }
    if (value === "") return fail(`option ${shown} needs a value`);
    if (flag.choices !== undefined && !flag.choices.includes(value)) {
      return fail(`option ${shown} must be one of: ${flag.choices.join(", ")}`);
    }
    flags[name] = value;
  }

  if (help) return { ok: true, args: { flags, positionals: {}, help: true } };

  const positionals: Record<string, string> = {};
  for (const [index, positional] of spec.positionals.entries()) {
    const value = values[index];
    if (value === undefined) {
      if (positional.required) return fail(`missing argument <${positional.name}>`);
      continue;
    }
    positionals[positional.name] = value;
  }
  const surplus = values[spec.positionals.length];
  if (surplus !== undefined) return fail(`unexpected argument ${quoteArg(surplus)}`);

  return { ok: true, args: { flags, positionals, help: false } };
}
