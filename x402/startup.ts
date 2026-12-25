// Startup helpers: retry checks that depend on outside services (Horizon, Soroban RPC, Friendbot)
// so a brief Stellar outage or rate limit does not kill the process before it starts serving.
//
// Configuration mistakes (bad address, missing trustline, wrong network) are not retried: they
// throw PermanentStartupError and the process exits right away, so safety checks stay fail-closed.

export class PermanentStartupError extends Error {
  override name = "PermanentStartupError";
}

/**
 * Reject a price setting that is not a positive integer of raw USDC units, or that is above
 * `max` when a ceiling is given. `name` is the environment variable, so the error says what to fix.
 */
export function checkPriceUnits(name: string, raw: string, max?: bigint): void {
  if (!/^[1-9][0-9]*$/.test(raw)) throw new PermanentStartupError(`${name} must be a positive integer, got "${raw}"`);
  if (max !== undefined && BigInt(raw) > max) {
    throw new PermanentStartupError(`${name} ${raw} is above MAX_PRICE_UNITS ${max}. Raise MAX_PRICE_UNITS if intended.`);
  }
}

export interface RetryOptions {
  /** Total attempts, including the first. */
  attempts?: number;
  /** Delay before the second attempt; doubles each time up to maxDelayMs. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

const envInt = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : fallback;
};

export async function withRetry<T>(label: string, fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? envInt("STARTUP_RETRY_ATTEMPTS", 8);
  const base = opts.baseDelayMs ?? envInt("STARTUP_RETRY_BASE_MS", 1000);
  const max = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((m: string) => console.warn(m));
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof PermanentStartupError || i >= attempts) throw e;
      const delay = Math.min(base * 2 ** (i - 1), max);
      log(`${label} failed (attempt ${i}/${attempts}): ${(e as Error).message}; retrying in ${delay} ms`);
      await sleep(delay);
    }
  }
}

/** fetch that treats 429 and 5xx as transient (thrown, so withRetry retries them). */
export async function fetchTransient(url: string, init?: RequestInit): Promise<Response> {
  const r = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  if (r.status === 429 || r.status >= 500) throw new Error(`${new URL(url).host} returned HTTP ${r.status}`);
  return r;
}
