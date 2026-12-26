import type { AcceptedSample, MetricsExporter } from "./types.js";

/**
 * Sends one datagram. UDP is best effort, so `send` reports nothing; an
 * implementation swallows errors. `close` resolves when the socket is closed.
 */
export interface DatagramSender {
  send(payload: Uint8Array): void;
  close(): Promise<void>;
}

/**
 * Which line format to write. `dogstatsd` carries labels as tags and has a
 * histogram type; `statsd` is the original protocol, which has neither, so
 * label values become name segments and histograms are sent as timers.
 */
export type StatsdDialect = "statsd" | "dogstatsd";

/** Settings of the StatsD exporter. */
export interface StatsdOptions {
  readonly sender: DatagramSender;
  readonly dialect: StatsdDialect;
  /** Replaces the leading `hail` of every metric name. Default: `hail`. */
  readonly prefix?: string;
  /**
   * Largest datagram payload in bytes. The default of 1432 fits one Ethernet
   * frame; use a smaller value across tunnels and a larger one on loopback.
   */
  readonly maxPacketBytes?: number;
}

/** A StatsD exporter: feed it accepted samples, flush it at the end of the work. */
export interface StatsdExporter extends MetricsExporter {
  /** Pass this as the registry's `onSample`. Never throws. */
  readonly onSample: (sample: AcceptedSample) => void;
}

const DEFAULT_MAX_PACKET_BYTES = 1432;

function segment(value: string): string {
  return value === "" ? "none" : value.replace(/[^A-Za-z0-9_-]/gu, "_");
}

function tagValue(value: string): string {
  return value.replace(/[,|#\s]/gu, "_");
}

function number(value: number): string {
  // Exponent notation is not part of the protocol; metric values here are far from needing it.
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}

/**
 * Renders one accepted sample as StatsD lines (usually one).
 *
 * - counter: `name:<increment>|c`; the registry hands over increments, which is what StatsD counts.
 * - gauge: `name:<value>|g`. A negative value is preceded by a reset to 0, because the protocol reads a signed gauge value as a change.
 * - histogram: `name:<value>|h` in DogStatsD. In plain StatsD the only distribution type is the timer, in milliseconds, so a metric in seconds is multiplied by 1000 and sent as `|ms`.
 *
 * Labels with an empty value are left out of DogStatsD tags; in plain StatsD
 * every declared label becomes one name segment so the series stay distinct.
 */
export function formatStatsdLines(
  sample: AcceptedSample,
  dialect: StatsdDialect,
  prefix = "hail",
): string[] {
  const { definition, labels, value, op } = sample;
  let name = definition.name.replace(/^hail/u, () => prefix);
  let tags = "";
  if (dialect === "dogstatsd") {
    const pairs = definition.labels
      .filter((label) => (labels[label] ?? "") !== "")
      .map((label) => `${label}:${tagValue(labels[label] ?? "")}`);
    if (pairs.length > 0) tags = `|#${pairs.join(",")}`;
  } else {
    for (const label of definition.labels) name += `.${segment(labels[label] ?? "")}`;
  }
  if (op === "inc") return [`${name}:${number(value)}|c${tags}`];
  if (op === "set") {
    const line = `${name}:${number(value)}|g${tags}`;
    return value < 0 ? [`${name}:0|g${tags}`, line] : [line];
  }
  if (dialect === "dogstatsd") return [`${name}:${number(value)}|h${tags}`];
  const millis = definition.unit === "seconds" ? value * 1000 : value;
  return [`${name}:${number(millis)}|ms`];
}

/**
 * Builds the StatsD exporter. Lines are packed into datagrams of at most
 * `maxPacketBytes`, separated by `\n`; a full datagram is sent at once and
 * the remainder on `flush`. There is no timer here: the caller flushes at an
 * interval and before it exits. A single line longer than a datagram is sent on its own.
 */
export function createStatsdExporter(options: StatsdOptions): StatsdExporter {
  const maxBytes = Math.max(64, options.maxPacketBytes ?? DEFAULT_MAX_PACKET_BYTES);
  let pending: string[] = [];
  let pendingBytes = 0;

  const sendPending = (): void => {
    if (pending.length === 0) return;
    const payload = Buffer.from(pending.join("\n"), "utf8");
    pending = [];
    pendingBytes = 0;
    try {
      options.sender.send(payload);
    } catch {
      // Best effort by design.
    }
  };

  return {
    onSample: (sample) => {
      for (const line of formatStatsdLines(sample, options.dialect, options.prefix)) {
        const bytes = Buffer.byteLength(line, "utf8");
        const joined = pending.length === 0 ? bytes : pendingBytes + 1 + bytes;
        if (pending.length > 0 && joined > maxBytes) {
          sendPending();
          pending.push(line);
          pendingBytes = bytes;
        } else {
          pending.push(line);
          pendingBytes = joined;
        }
      }
    },
    flush: () => {
      sendPending();
      return Promise.resolve();
    },
  };
}
