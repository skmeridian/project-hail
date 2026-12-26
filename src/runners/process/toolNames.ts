import { TOOL_NAMES } from "../direct/tools.js";

/** The built-in tools of the agents Hail knows, as their output names them. */
export const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  // Claude Code
  ...["Agent", "Bash", "BashOutput", "Edit", "Glob", "Grep", "KillShell", "MultiEdit"],
  ...["NotebookEdit", "Read", "Skill", "Task", "TodoWrite", "WebFetch", "WebSearch", "Write"],
  // Codex
  ...["command_execution", "exec", "file_change", "mcp_tool_call", "web_search"],
  // Grok
  ...["grep", "list_dir", "read_file", "run_terminal_cmd", "run_terminal_command"],
  ...["search_replace", "write"],
  // Hail's own runner
  ...Object.values(TOOL_NAMES),
]);

/**
 * The name of a tool as it may leave the run's log: a known name, or `other`.
 * Pure. The name comes out of the agent's output, so an invented or private
 * one could say anything, and the row is read by status reports and exports.
 */
export function knownToolName(name: string): string {
  return KNOWN_TOOLS.has(name) ? name : "other";
}
