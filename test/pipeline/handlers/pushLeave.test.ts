import assert from "node:assert/strict";
import { test } from "node:test";
import { pushUnlessStopped } from "../../../src/pipeline/handlers/pushLeave.js";
import { assertMayLeave, assertMaySend, withSendCheck } from "../../../src/util/sendCheck.js";

/** Runs one push whose surrounding job is taken back while `look` reads. */
const pushWhile = async (live: boolean, takenBack: boolean) => {
  const seen = { sent: 0, unsent: 0, looks: 0 };
  let mine = true;
  const push = withSendCheck(
    () => (mine ? Promise.resolve() : Promise.reject(new Error("the job was taken back"))),
    () =>
      pushUnlessStopped(
        () => Promise.resolve(),
        live,
        () => {
          seen.looks += 1;
          if (takenBack) mine = false;
          return Promise.resolve(null);
        },
        async () => {
          await assertMaySend();
          await assertMayLeave();
          seen.sent += 1;
        },
        () => {
          seen.unsent += 1;
          return Promise.resolve();
        },
      ),
  );
  const error = await push.then(
    () => null,
    (thrown: unknown) => (thrown instanceof Error ? thrown.message : "?"),
  );
  return { ...seen, error };
};

test("a job that is taken back while the last reads run sends nothing", async () => {
  assert.deepEqual(await pushWhile(true, true), {
    ...{ sent: 0, unsent: 1, looks: 1 },
    error: "the job was taken back",
  });
});

test("the last reads run once for a live push and never for a dry run", async () => {
  assert.deepEqual(await pushWhile(true, false), { sent: 1, unsent: 0, looks: 1, error: null });
  assert.deepEqual(await pushWhile(false, true), { sent: 1, unsent: 0, looks: 0, error: null });
});
