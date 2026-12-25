import { test } from "node:test";
import assert from "node:assert/strict";
import { PermanentStartupError, checkPriceUnits, withRetry } from "./startup.ts";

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

test("price check accepts positive integers up to and including the ceiling", () => {
  checkPriceUnits("COIN_PRICE_MELT", "1");
  checkPriceUnits("COIN_PRICE_MELT", "99999999999"); // no ceiling given (Testnet)
  checkPriceUnits("COIN_PRICE_MELT", "10000000", 10_000_000n);
});

test("price check rejects anything that is not a positive integer", () => {
  for (const bad of ["", "0", "-1", "0.001", "1e4", " 10000", "010000", "abc"]) {
    assert.throws(() => checkPriceUnits("COIN_PRICE_BULK", bad),
      (e: Error) => e instanceof PermanentStartupError && e.message.startsWith("COIN_PRICE_BULK must be a positive integer"), bad);
  }
});

test("price check rejects prices above the ceiling and names the setting", () => {
  assert.throws(() => checkPriceUnits("COIN_PRICE_SCENARIO", "10000001", 10_000_000n),
    (e: Error) => e instanceof PermanentStartupError && /^COIN_PRICE_SCENARIO 10000001 is above MAX_PRICE_UNITS 10000000/.test(e.message));
});
