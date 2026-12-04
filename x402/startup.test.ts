import { test } from "node:test";
import assert from "node:assert/strict";
import { PermanentStartupError, withRetry } from "./startup.ts";

const quiet = { sleep: async () => {}, log: () => {} };

test("retries transient failures until success", async () => {
  let calls = 0;
  const out = await withRetry("x", async () => { if (++calls < 3) throw new Error("down"); return "ok"; }, quiet);
  assert.equal(out, "ok");
  assert.equal(calls, 3);
});

test("gives up after the configured attempts", async () => {
  let calls = 0;
  await assert.rejects(withRetry("x", async () => { calls++; throw new Error("down"); }, { ...quiet, attempts: 4 }), /down/);
  assert.equal(calls, 4);
});

test("does not retry permanent configuration errors", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry("x", async () => { calls++; throw new PermanentStartupError("bad PAY_TO"); }, quiet),
    PermanentStartupError,
  );
  assert.equal(calls, 1);
});

test("backs off exponentially with a cap", async () => {
  const delays: number[] = [];
  await assert.rejects(withRetry("x", async () => { throw new Error("down"); },
    { attempts: 6, baseDelayMs: 1000, maxDelayMs: 5000, log: () => {}, sleep: async (ms) => { delays.push(ms); } }));
  assert.deepEqual(delays, [1000, 2000, 4000, 5000, 5000]);
});
