import { TransientError } from "../../src/core/types.js";
import type { ConflictTries, RecordedTry } from "../../src/pipeline/limits/conflictTries.js";

type Started = Parameters<ConflictTries["started"]>[0];

/** In-memory `ConflictTries` with the rules of the Postgres store. */
export class MemoryConflictTries implements ConflictTries {
  readonly rows: (Started & { madeHead: string | null; givenBack: boolean })[] = [];

  private of(threadKey: string) {
    return this.rows.filter((row) => row.threadKey === threadKey);
  }

  list(threadKey: string): Promise<readonly RecordedTry[]> {
    return Promise.resolve(
      this.of(threadKey).map(({ files, conflictTry, madeHead, givenBack, headSha, baseSha }) => ({
        ...{ headSha, baseSha, returned: givenBack },
        files,
        extension: conflictTry.extension,
        settled: madeHead !== null,
      })),
    );
  }

  started(attempt: Started): Promise<void> {
    if (attempt.files.length === 0) return Promise.reject(new Error("no files"));
    if (this.of(attempt.threadKey).length + 1 !== attempt.conflictTry.ordinal) {
      return Promise.reject(new TransientError("another conflict attempt was recorded meanwhile"));
    }
    this.rows.push({ ...attempt, madeHead: null, givenBack: false });
    return Promise.resolve();
  }

  settled(merge: Parameters<ConflictTries["settled"]>[0]): Promise<void> {
    const rows = this.of(merge.threadKey);
    const newest = rows.findLast(
      (row) => row.headSha === merge.headSha && row.baseSha === merge.baseSha && !row.givenBack,
    );
    if (newest?.madeHead === null && !rows.some((row) => row.madeHead === merge.madeHead)) {
      newest.madeHead = merge.madeHead;
    }
    return Promise.resolve();
  }

  returned(merge: Parameters<ConflictTries["returned"]>[0]): Promise<void> {
    const row = this.of(merge.threadKey)[merge.conflictTry.ordinal - 1];
    if (row?.headSha === merge.headSha && row.baseSha === merge.baseSha && row.madeHead === null) {
      row.givenBack = true;
    }
    return Promise.resolve();
  }
}
