/**
 * Reads an agent CLI's output according to a spec's rules and produces
 * normalised events and the final answer. Output is untrusted text: the
 * parser never throws on it, never evaluates it, and a line it does not
 * understand becomes a `raw` event so the transcript and the activity
 * heartbeat keep working. It decides no verdict; the final answer is handed
 * on as text for the result protocol to validate.
 */
import type { AgentEvent, ExitInfo, StreamParser } from "../types.js";
import { asText, matchesConditions, readCount, readFields, readPath } from "./jsonPath.js";
import type { AdapterSpec, EventRule } from "./schema.js";

/** What one pass over the output collected, beyond the events themselves. */
export interface ParseState {
  /** Text events in order. */
  readonly texts: string[];
  /** Text of the last `final` event that carried any. */
  finalText: string;
  /** Text of `error` events and of failed `final` events; the input to failure classification. */
  readonly errors: string[];
  /** True once a `final` event was emitted for this run. */
  finalEmitted: boolean;
}

function build(rule: EventRule, source: unknown, state: ParseState): AgentEvent | null {
  const field = (key: string): unknown => {
    const path = rule.fields[key];
    return path === undefined ? undefined : readPath(source, path);
  };
  const fields = (key: string): unknown => {
    const paths = rule.fields[key];
    return paths === undefined ? undefined : readFields(source, paths);
  };
  const text = asText(field("text"));
  switch (rule.emit) {
    case "ignore":
      return null;
    case "init": {
      const model = asText(field("model"));
      return { kind: "init", ...(model === undefined ? {} : { model }) };
    }
    case "text":
    case "thinking":
      if (text === undefined || text === "") return null;
      if (rule.emit === "text") state.texts.push(text);
      return { kind: rule.emit, text };
    case "tool": {
      const id = asText(field("id"));
      const input = fields("input");
      return {
        kind: "tool",
        name: asText(field("name")) ?? "unknown",
        ...(id === undefined ? {} : { id }),
        ...(input === undefined ? {} : { input }),
      };
    }
    case "tool-result": {
      const id = asText(field("id"));
      const ok = field("ok");
      const name = asText(field("name"));
      const exitCode = field("exitCode");
      const output = fields("output");
      return {
        kind: "tool-result",
        ...(id === undefined ? {} : { id }),
        ...(name === undefined ? {} : { name }),
        ...(typeof ok === "boolean" ? { ok } : {}),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        ...(output === undefined ? {} : { output }),
      };
    }
    case "usage": {
      const usage: Record<string, number> = {};
      for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "costUsd", "turns"]) {
        const path = rule.fields[key];
        const value = path === undefined ? undefined : readCount(source, path);
        if (value !== undefined) usage[key] = value;
      }
      return Object.keys(usage).length === 0 ? null : { kind: "usage", ...usage };
    }
    case "final": {
      state.finalEmitted = true;
      const isError = field("isError") === true;
      if (text !== undefined && text !== "") {
        if (isError) state.errors.push(text);
        else state.finalText = text;
      }
      return {
        kind: "final",
        ...(text === undefined ? {} : { text }),
        ...(isError ? { isError } : {}),
      };
    }
    case "error": {
      const message = text ?? asText(source) ?? "";
      state.errors.push(message);
      return { kind: "raw", stream: "stdout", line: message };
    }
  }
}

/** Applies a spec's event rules to one stdout line. Exported so classification can re-read a finished run. */
export function parseJsonLine(spec: AdapterSpec, line: string, state: ParseState): AgentEvent[] {
  const raw: AgentEvent[] = [{ kind: "raw", stream: "stdout", line }];
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return line.trim() === "" ? [] : raw;
  }
  if (typeof event !== "object" || event === null) return raw;

  // Elements of one array keep their order in the event even when different
  // rules pick them up, so text and tool calls stay in the sequence they happened.
  const found: { readonly position: number; readonly event: AgentEvent }[] = [];
  let matched = false;
  for (const rule of spec.output.events) {
    if (!matchesConditions(event, rule.when)) continue;
    let sources: (readonly [number, unknown])[] = [[Number.MAX_SAFE_INTEGER, event]];
    if (rule.each !== undefined) {
      const list = readPath(event, rule.each);
      sources = (Array.isArray(list) ? (list as unknown[]) : [])
        .map((item, index) => [index, item] as const)
        .filter(([, item]) => matchesConditions(item, rule.item));
    }
    for (const [position, source] of sources) {
      matched = true;
      const built = build(rule, source, state);
      if (built !== null) found.push({ position, event: built });
    }
  }
  const events = found.sort((a, b) => a.position - b.position).map((entry) => entry.event);
  return matched ? events : raw;
}

/** A fresh, empty parse state. */
export function newParseState(): ParseState {
  return { texts: [], finalText: "", errors: [], finalEmitted: false };
}

/**
 * A parser for one run. The final answer comes from the first non-empty
 * source in `output.final.from`; when all are empty the answer is empty,
 * which the host treats as "no final answer", never as a pass.
 *
 * Every run that has a final answer yields exactly one way of saying so in
 * the event stream: a `final` event from the output itself (an event rule or
 * the `final_signal` line), which lets the host arm its post-final timer
 * while the process is still running, or, when the output had none, one
 * `final` event returned by `finish`. The second form arrives after the
 * exit, so it completes the transcript but cannot shorten a wait.
 */
export function createParser(spec: AdapterSpec): StreamParser {
  const state = newParseState();
  const jsonl = spec.output.format === "jsonl";
  const signal = spec.output.final_signal;
  const signalRe = signal === undefined ? null : new RegExp(signal.pattern, "iu");
  let signalled = false;

  const checkSignal = (stream: "stdout" | "stderr", line: string): AgentEvent[] => {
    if (signalRe === null || signalled || signal?.stream !== stream) return [];
    if (!signalRe.test(line)) return [];
    signalled = true;
    state.finalEmitted = true;
    return [{ kind: "final" }];
  };
  const strip = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);

  return {
    onStdout(rawLine) {
      const line = strip(rawLine);
      if (jsonl) return parseJsonLine(spec, line, state);
      state.texts.push(`${line}\n`);
      return [{ kind: "text", text: line }, ...checkSignal("stdout", line)];
    },
    onStderr(rawLine) {
      const line = strip(rawLine);
      return [{ kind: "raw", stream: "stderr", line }, ...checkSignal("stderr", line)];
    },
    finish(exit: ExitInfo) {
      const read: Record<(typeof spec.output.final.from)[number], () => string> = {
        event: () => state.finalText,
        "text-all": () => state.texts.join(""),
        "text-last": () => state.texts.at(-1) ?? "",
        stdout: () => exit.stdout,
        file: () => exit.readFile(spec.output.final.file ?? "") ?? "",
      };
      for (const source of spec.output.final.from) {
        const text = read[source]().trim();
        if (text === "") continue;
        return state.finalEmitted
          ? { finalMessage: text }
          : { finalMessage: text, events: [{ kind: "final", text }] };
      }
      return { finalMessage: "" };
    },
  };
}
