import { z } from "zod";

import type { JsonObject } from "../../core/types.js";
import { redact } from "../../util/redact.js";
import { isAbort } from "./errors.js";
import { ToolError, type ToolHost } from "./toolHost.js";
import type { ToolCall, ToolResult, ToolSpec } from "./types.js";

/** Names of the tools a direct runner offers. A stable contract: prompts and transcripts refer to them. */
export const TOOL_NAMES = {
  readFile: "read_file",
  listDir: "list_dir",
  search: "search",
  applyEdit: "apply_edit",
  runCommand: "run_command",
} as const;

const pathText = "Path relative to the repository root, with forward slashes.";

function schema(properties: Record<string, JsonObject>, required: readonly string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const readFileInput = z.strictObject({
  path: z.string(),
  start_line: z.number().int().positive().optional(),
  max_lines: z.number().int().positive().optional(),
});
const listDirInput = z.strictObject({ path: z.string().optional() });
const searchInput = z.strictObject({
  query: z.string().min(1),
  path: z.string().optional(),
  case_sensitive: z.boolean().optional(),
});
const applyEditInput = z.strictObject({
  path: z.string(),
  old_text: z.string(),
  new_text: z.string(),
});
const runCommandInput = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
});

/**
 * The tool definitions for one run. Pure.
 *
 * Invariant: a tool the run may not use is not offered at all. A read-only
 * run gets exactly the three read tools; the edit tool needs `canWrite`, and
 * the command tool needs `canWrite` and a non-empty allow-list. The host
 * still refuses a call to a tool that was not offered.
 */
export function toolSpecsFor(host: Pick<ToolHost, "canWrite" | "commands">): ToolSpec[] {
  const specs: ToolSpec[] = [
    {
      name: TOOL_NAMES.readFile,
      description:
        "Read a text file from the repository. Returns numbered lines. Use start_line and max_lines for a large file.",
      parameters: schema(
        {
          path: { type: "string", description: pathText },
          start_line: { type: "integer", description: "First line to return, from 1." },
          max_lines: { type: "integer", description: "Most lines to return." },
        },
        ["path"],
      ),
    },
    {
      name: TOOL_NAMES.listDir,
      description:
        "List the entries of a directory in the repository. Directories end with a slash.",
      parameters: schema(
        { path: { type: "string", description: `${pathText} Omit for the root.` } },
        [],
      ),
    },
    {
      name: TOOL_NAMES.search,
      description:
        "Find lines containing a literal text (not a regular expression) in the repository's text files.",
      parameters: schema(
        {
          query: { type: "string", description: "The exact text to look for." },
          path: { type: "string", description: `File or directory to search. ${pathText}` },
          case_sensitive: { type: "boolean", description: "Default false." },
        },
        ["query"],
      ),
    },
  ];
  if (!host.canWrite) return specs;
  specs.push({
    name: TOOL_NAMES.applyEdit,
    description:
      "Edit a file by replacing one exact occurrence of old_text with new_text. old_text must match the file exactly and occur once. To create a new file, give an empty old_text.",
    parameters: schema(
      {
        path: { type: "string", description: pathText },
        old_text: { type: "string", description: "Exact text to replace; empty to create a file." },
        new_text: { type: "string", description: "The replacement text." },
      },
      ["path", "old_text", "new_text"],
    ),
  });
  if (host.commands.length > 0) {
    specs.push({
      name: TOOL_NAMES.runCommand,
      description: `Run one of the allowed commands in the repository root. No shell: give the command and its arguments separately. The whole command line must have one of these shapes, where {path} and {paths} are repository-relative paths and {text} is one free-text argument; none may start with a dash: ${host.commands.join("; ")}.`,
      parameters: schema(
        {
          command: { type: "string", description: "The command name, exactly as allowed." },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Arguments, one per item.",
          },
        },
        ["command"],
      ),
    });
  }
  return specs;
}

function parse<T>(type: z.ZodType<T>, input: unknown): T {
  const result = type.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
  throw new ToolError(
    "invalid-input",
    `invalid arguments: ${where}${issue?.message ?? "bad input"}`,
  );
}

function note(truncated: boolean): string {
  return truncated ? "\n[output truncated: narrow the request to see the rest]" : "";
}

async function dispatch(host: ToolHost, call: ToolCall, signal: AbortSignal): Promise<string> {
  const offered = toolSpecsFor(host).some((spec) => spec.name === call.name);
  if (!offered) throw new ToolError("not-allowed", `unknown or unavailable tool: ${call.name}`);
  switch (call.name) {
    case TOOL_NAMES.readFile: {
      const input = parse(readFileInput, call.input);
      const result = await host.readFile({
        path: input.path,
        ...(input.start_line === undefined ? {} : { startLine: input.start_line }),
        ...(input.max_lines === undefined ? {} : { maxLines: input.max_lines }),
      });
      const numbered = result.text
        .split("\n")
        .map((line, index) => `${String(result.firstLine + index)}\t${line}`)
        .join("\n");
      const header = `lines ${String(result.firstLine)}-${String(result.lastLine)} of ${String(result.totalLines)}`;
      return result.totalLines === 0
        ? "(empty file)"
        : `${header}\n${numbered}${note(result.truncated)}`;
    }
    case TOOL_NAMES.listDir: {
      const input = parse(listDirInput, call.input);
      const result = await host.listDir({ path: input.path ?? "." });
      const names = result.entries.map((entry) =>
        entry.kind === "dir" ? `${entry.name}/` : entry.name,
      );
      return names.length === 0 ? "(empty directory)" : names.join("\n") + note(result.truncated);
    }
    case TOOL_NAMES.search: {
      const input = parse(searchInput, call.input);
      const result = await host.search(
        {
          query: input.query,
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.case_sensitive === undefined ? {} : { caseSensitive: input.case_sensitive }),
        },
        signal,
      );
      const lines = result.matches.map(
        (match) => `${match.path}:${String(match.line)}: ${match.text}`,
      );
      return lines.length === 0 ? "(no matches)" : lines.join("\n") + note(result.truncated);
    }
    case TOOL_NAMES.applyEdit: {
      const input = parse(applyEditInput, call.input);
      const result = await host.applyEdit({
        path: input.path,
        oldText: input.old_text,
        newText: input.new_text,
      });
      return result.created ? "created" : "edited";
    }
    default: {
      const input = parse(runCommandInput, call.input);
      const result = await host.runCommand(
        { command: input.command, args: input.args ?? [] },
        signal,
      );
      const status = result.timedOut ? "timed out" : `exit code ${String(result.exitCode)}`;
      return `${status}\n${result.output}${note(result.truncated)}`;
    }
  }
}

/**
 * Runs one tool call and always returns a result for it. Model-written
 * arguments are validated against a strict schema before the host is
 * touched; a refusal or a failure comes back as an error result the model
 * can read, never as an exception, so a bad call cannot end the run. Only an
 * abort propagates. The output is redacted and cut to `maxOutputChars`, so a
 * secret in a file or in a command's output does not travel to the provider
 * through this path and no single result can flood the context.
 */
export async function executeTool(
  host: ToolHost,
  call: ToolCall,
  signal: AbortSignal,
  maxOutputChars: number,
): Promise<ToolResult> {
  const finish = (output: string, isError: boolean): ToolResult => {
    const clean = redact(output);
    const cut = clean.length > maxOutputChars;
    return {
      callId: call.id,
      name: call.name,
      output: cut ? `${clean.slice(0, maxOutputChars)}\n[output truncated]` : clean,
      isError,
    };
  };
  if (call.input === undefined) {
    return finish(`invalid arguments: ${call.inputError ?? "not a JSON object"}`, true);
  }
  try {
    return finish(await dispatch(host, call, signal), false);
  } catch (error) {
    if (signal.aborted || isAbort(error)) throw error;
    if (error instanceof ToolError) return finish(`${error.code}: ${error.message}`, true);
    // An unexpected failure is reported without its message: that could hold a host path.
    return finish("failed: the tool could not complete", true);
  }
}
