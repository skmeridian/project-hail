import { formatJsonLine } from "./logging.js";
import type { LogSink } from "./logging.js";

/**
 * The file operations the rotating sink needs. Synchronous on purpose: a log
 * line is written in order and is on disk before the next statement runs.
 * `size` returns 0 for a file that does not exist; `remove` and `rename`
 * do nothing when the source does not exist.
 */
export interface LogFileSystem {
  size(path: string): number;
  append(path: string, text: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

/** Settings of the rotating file sink. */
export interface FileSinkOptions {
  readonly fs: LogFileSystem;
  /** The active file. Rotated files are `<path>.1` (newest) to `<path>.<maxFiles>`. */
  readonly path: string;
  /** The active file is rotated before a write would take it past this size. */
  readonly maxBytes: number;
  /** How many rotated files are kept; the oldest is deleted. 0 keeps none. */
  readonly maxFiles: number;
}

/**
 * A sink that appends JSON lines to a file and rotates it by size, so the log
 * can never use more than about `maxBytes * (maxFiles + 1)` of disk.
 *
 * A rotation that fails (a file held open by another program, a permission
 * error) is retried on the next write and the line is appended to the active
 * file meanwhile: a line is never dropped to keep a size promise. A failing
 * append throws to the logger, which skips this sink for that record.
 */
export function rotatingFileSink(options: FileSinkOptions): LogSink {
  const { fs, path } = options;
  const maxBytes = Math.max(1, options.maxBytes);
  const maxFiles = Math.max(0, Math.floor(options.maxFiles));
  let size: number | undefined;

  const rotate = (): void => {
    if (maxFiles === 0) {
      fs.remove(path);
      return;
    }
    fs.remove(`${path}.${String(maxFiles)}`);
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      fs.rename(`${path}.${String(index)}`, `${path}.${String(index + 1)}`);
    }
    fs.rename(path, `${path}.1`);
  };

  return {
    write: (record) => {
      const text = `${formatJsonLine(record)}\n`;
      const bytes = Buffer.byteLength(text, "utf8");
      size ??= fs.size(path);
      if (size > 0 && size + bytes > maxBytes) {
        try {
          rotate();
          size = 0;
        } catch {
          // Keep writing to the active file; the next write tries again.
        }
      }
      fs.append(path, text);
      size += bytes;
    },
    flush: () => Promise.resolve(),
  };
}
