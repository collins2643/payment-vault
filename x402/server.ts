// x402 server for Stellar. Payments go to PAY_TO: a wallet (G...) or the Payment Vault (C...).
// Shape based on https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { StrKey, rpc } from "@stellar/stellar-sdk";
import { AuditStore, auditPath } from "./audit-store.ts";
import { PermanentStartupError, fetchTransient, withRetry } from "./startup.ts";
import { createPaymentAudit } from "./payment-audit.ts";
import { registerDemo, type Settlement } from "./demo.ts";
import { coinPaidRoutes, coinRouter } from "./coins/routes.ts";

// ---- Settings --------------------------------------------------------------
const MAINNET = process.env.STELLAR_NETWORK === "mainnet";
const NETWORK = MAINNET ? "stellar:pubnet" : "stellar:testnet";
const PAY_TO = process.env.PAY_TO ?? process.env.VAULT_ADDRESS ?? "";
const USDC = MAINNET
  ? "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"
  : "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const USDC_ISSUER = MAINNET
  ? "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
  : "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const HORIZON = MAINNET ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
const RPC_URL = process.env.STELLAR_RPC_URL
  ?? (MAINNET ? "https://mainnet.sorobanrpc.com" : "https://soroban-testnet.stellar.org");
// Payment service. Testnet default: Coinbase's free one. Mainnet: you must set one
// (e.g. OpenZeppelin https://channels.openzeppelin.com/x402 with FACILITATOR_API_KEY).
const FACILITATOR = process.env.FACILITATOR_URL ?? (MAINNET ? "" : "https://www.x402.org/facilitator");
const FACILITATOR_KEY = process.env.FACILITATOR_API_KEY;
const PRICE_UNITS = process.env.PRICE_UNITS ?? "10000"; // 0.001 USDC (7 decimals)

// ---- Safety checks at startup ---------------------------------------------
// Configuration mistakes throw PermanentStartupError (exit at once, fail closed). Network trouble
// reaching Horizon or Soroban RPC is retried with backoff so a brief Stellar outage does not crash us.
async function checkPayTo() {
  if (PAY_TO === USDC) throw new PermanentStartupError("PAY_TO cannot be the USDC contract itself");
  if (!FACILITATOR) throw new PermanentStartupError("Set FACILITATOR_URL for mainnet");
  if (StrKey.isValidEd25519PublicKey(PAY_TO)) {
    // Wallet: must exist and hold a USDC trustline, or payments fail.
    await withRetry("PAY_TO wallet check", async () => {
      const r = await fetchTransient(`${HORIZON}/accounts/${PAY_TO}`);
      if (r.status === 404) throw new PermanentStartupError(`Wallet ${PAY_TO} does not exist on ${NETWORK}`);
      if (!r.ok) throw new Error(`Horizon returned HTTP ${r.status}`);
      const acct: any = await r.json();
      const ok = acct.balances.some((b: any) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER);
      if (!ok) throw new PermanentStartupError(`Wallet ${PAY_TO} has no USDC trustline on ${NETWORK}. Add one in your wallet app.`);
    });
  } else if (StrKey.isValidContract(PAY_TO)) {
    // Contract: something must actually be deployed there. RPC errors are retried; after the
    // last attempt the process exits and Railway restarts it.
    await withRetry("PAY_TO contract check", async () => {
      try { await new rpc.Server(RPC_URL).getContractWasmByContractId(PAY_TO); }
      catch (e) { throw new Error(`No contract found at ${PAY_TO} on ${NETWORK} (${(e as Error).message})`); }
    });
  } else {
    throw new PermanentStartupError(`Bad PAY_TO address: "${PAY_TO}" (use a G... wallet or C... contract; M... is not supported)`);
  }
}

// ---- Server ---------------------------------------------------------------
// Open durable storage before accepting requests or contacting a payment service.
const audit = createPaymentAudit(new AuditStore(auditPath()), {
  network: NETWORK,
  deploymentId: process.env.RAILWAY_DEPLOYMENT_ID,
  serviceId: process.env.RAILWAY_SERVICE_ID,
  environmentId: process.env.RAILWAY_ENVIRONMENT_ID,
  // Every paid route must be listed: settlement on an unaudited route is aborted (fail closed).
  routes: ["GET /weather", ...Object.keys(coinPaidRoutes(NETWORK, PAY_TO, USDC))],
});
await checkPayTo();
const headers = FACILITATOR_KEY ? { Authorization: `Bearer ${FACILITATOR_KEY}` } : undefined;
const facilitator = new HTTPFacilitatorClient({
  url: FACILITATOR,
  createAuthHeaders: headers ? async () => ({ verify: headers, settle: headers, supported: headers }) : undefined,
});

// Keep the last few settlements in memory for the demo page, and log each one.
const settlements: Settlement[] = [];
const explorer = `https://stellar.expert/explorer/${MAINNET ? "public" : "testnet"}/tx/`;
const resourceServer = audit.attach(
  new x402ResourceServer(facilitator).register(NETWORK, new ExactStellarScheme()),
);
resourceServer.onAfterSettle(async ({ result, requirements }) => {
  if (!result.success) return;
  settlements.unshift({ tx: result.transaction, kind: "x402 payment settled into the vault",
    at: new Date().toISOString(), amount: result.amount ?? requirements.amount, payer: result.payer });
  settlements.splice(10);
  console.log(`settled ${requirements.amount} units from ${result.payer}: ${explorer}${result.transaction}`);
});
resourceServer.onSettleFailure(async ({ error }) => { console.error(`settlement failed: ${error.message}`); });

const app = express();
app.set("trust proxy", true); // Railway sits behind a proxy; needed for per-visitor demo limits
app.use(audit.middleware);
app.use(paymentMiddleware(
  {
    "GET /weather": {
      accepts: [{ scheme: "exact", network: NETWORK, payTo: PAY_TO, price: { asset: USDC, amount: PRICE_UNITS } }],
      description: "Weather data",
      mimeType: "application/json",
    },
    ...coinPaidRoutes(NETWORK, PAY_TO, USDC), // wheat cent valuation API (coins/)
  },
  resourceServer,
));
app.get("/health", (_req, res) => res.status(audit.isHealthy() ? 200 : 503)
  .send(audit.isHealthy() ? "ok" : "audit unavailable")); // free; no health-probe database growth
app.get("/weather", (_req, res) => res.json({ forecast: "sunny" }));
app.use(coinRouter()); // GET /coins is free (catalog); /coins/* data routes are paid

const PORT = Number(process.env.PORT ?? 4021);
registerDemo(app, { mainnet: MAINNET, network: NETWORK, payTo: PAY_TO, usdc: USDC, rpcUrl: RPC_URL, port: PORT,
  priceUnits: PRICE_UNITS, facilitator: FACILITATOR, settlements });
app.listen(PORT, () => console.log(`x402 server on :${PORT} (${NETWORK}), paying ${PAY_TO}`));
