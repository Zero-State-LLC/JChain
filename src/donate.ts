// The donate surface (docs/plans/x402-monetization.md, step 0: humans first).
// GET /donate is a static page and always live. POST /v1/donate is the paid
// x402 route behind X402_ENABLED (default off): while the flag is off the route
// answers exactly like any unknown /v1 path does today, so production behavior is
// unchanged until someone flips the var.
import { Hono } from "hono";
import { DONATE_CSS, DONATE_SCRIPT, donateBodyHtml } from "./donate-page";
import { DESCRIPTIONS, SITE_CSS, TOKENS_CSS, document } from "./html";
import { ERRORS, errorResponse, htmlResponse, jsonResponse } from "./http";
import { hoursAhead, uuidv7 } from "./ids";
import { canonicalJson, idempotencyInsert, readIdempotency } from "./idempotency";
import { sha256Hex } from "./credential";
import { helpLinkHeader } from "./discovery";
import { parsePolicy } from "./policy";
import type { AppEnv, Ctx as PageCtx } from "./hono-env";
import {
  decodePaymentSignature,
  donateConfig,
  encodePaymentHeader,
  paymentMatchesConfig,
  paymentRequired,
  settlePayment,
  settlementFrom,
  verifyPayment,
  x402Enabled,
  type DonateConfig,
  type PaymentPayload,
  type SettlementResponse,
} from "./x402";

const ROUTE = "POST /v1/donate";
const RETRY_AFTER_SECONDS = "60";

export function mountDonate(app: Hono<AppEnv>): void {
  app.get("/donate", donatePage);
  app.post("/v1/donate", donatePay);
}

const PAGE_CACHE = "public, max-age=300";

function donatePage(_c: PageCtx): Response {
  const requestId = uuidv7();
  const response = htmlResponse(requestId, document("Donate", donateBodyHtml(), {
    section: "donate",
    description: DESCRIPTIONS.donate(),
    styles: [TOKENS_CSS, SITE_CSS, DONATE_CSS],
    extraHead: `<script src="${DONATE_SCRIPT}" defer></script>`,
  }));
  response.headers.set("cache-control", PAGE_CACHE);
  return response;
}

async function donatePay(c: PageCtx): Promise<Response> {
  const requestId = c.get("requestId");
  const policy = c.get("policy");
  if (!x402Enabled(c.env)) return unknownRoute(c, requestId);
  const config = donateConfig(c.env);
  if (config === null) return paymentUnavailable(requestId, "donate x402 config invalid or missing");
  const required = encodePaymentHeader(paymentRequired(config, new URL(c.req.url).href));
  const header = c.req.header("payment-signature");
  if (header === undefined || header.trim() === "") {
    console.log(JSON.stringify({
      message: "x402 donate challenge", x402_enabled: true, route: ROUTE,
      network: config.network, amount: config.amount,
    }));
    return challenge(requestId, required);
  }
  const decoded = await decodePaymentSignature(header);
  if (!decoded.ok) return errorResponse(requestId, "payment_invalid");
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!paymentMatchesConfig(decoded.payload, config, nowSeconds)) {
    return errorResponse(requestId, "payment_invalid");
  }
  const payload = decoded.payload;
  const payer = payload.payload.authorization.from.toLowerCase();
  // Replay protection is the existing idempotency window, not a second scheme: the
  // payment signature hash is the key, so a retried settled payment replays the
  // original result instead of charging again.
  const paymentHash = await sha256Hex(payload.payload.signature);
  const bodyHash = await sha256Hex(canonicalJson(payload.accepted));
  const prior = await readIdempotency(c.env.DB, payer, ROUTE, paymentHash, bodyHash);
  if (prior.action === "replay") return jsonResponse(requestId, prior.body, prior.status);
  if (prior.action === "conflict") return errorResponse(requestId, "idempotency_conflict");

  const settlement = config.verifyMode === "local"
    ? await localSettlement(config, payload, paymentHash)
    : await facilitatorSettle(config, payload, requestId);
  if (settlement === null) return paymentUnavailable(requestId, "x402 facilitator unavailable");
  if (!settlement.success) {
    return challenge(requestId, required, encodePaymentHeader(settlement));
  }

  const body: Record<string, unknown> = {
    status: "received",
    network: settlement.network,
    amount: payload.accepted.amount,
    token: "USDC",
    transaction: settlement.transaction,
    mode: config.verifyMode,
  };
  try {
    await idempotencyInsert(
      c.env.DB, payer, ROUTE, paymentHash, bodyHash, 200, body,
      hoursAhead(policy.retention.idempotency_hours),
    ).run();
  } catch {
    const raced = await readIdempotency(c.env.DB, payer, ROUTE, paymentHash, bodyHash);
    if (raced.action === "replay") return jsonResponse(requestId, raced.body, raced.status);
    console.error(JSON.stringify({ message: "x402 donate store failed", route: ROUTE, request_id: requestId }));
  }
  console.log(JSON.stringify({
    message: "x402 donate settled", x402_enabled: true, route: ROUTE,
    network: config.network, amount: payload.accepted.amount, mode: config.verifyMode,
    transaction: settlement.transaction, payment_hash: paymentHash,
  }));
  const response = jsonResponse(requestId, body, 200);
  response.headers.set("PAYMENT-RESPONSE", encodePaymentHeader(settlement));
  return response;
}

// Verify then settle through the facilitator, in the spec's authorization order.
// Any outage returns null: the caller answers 503 and never serves free.
async function facilitatorSettle(
  config: DonateConfig,
  payload: PaymentPayload,
  requestId: string,
): Promise<SettlementResponse | null> {
  const verify = await verifyPayment(config, payload, globalThis.fetch);
  if (verify.kind === "unavailable") {
    console.error(JSON.stringify({ message: "x402 facilitator verify unavailable", route: ROUTE, request_id: requestId }));
    return null;
  }
  if (verify.body.isValid !== true) {
    return {
      success: false,
      transaction: "",
      network: config.caip2,
      payer: typeof verify.body.payer === "string" ? verify.body.payer : "",
      ...(typeof verify.body.invalidReason === "string"
        ? { errorReason: verify.body.invalidReason }
        : { errorReason: "payment_invalid" }),
    };
  }
  const settle = await settlePayment(config, payload, globalThis.fetch);
  if (settle.kind === "unavailable") {
    console.error(JSON.stringify({ message: "x402 facilitator settle unavailable", route: ROUTE, request_id: requestId }));
    return null;
  }
  return settlementFrom(settle.body, config, typeof verify.body.payer === "string" ? verify.body.payer : "");
}

// Local mode checks the payment the Worker can check on its own: accepted terms equal
// the offered ones and the authorization is well-formed and in-window (both already
// checked by the caller), and no funds move and no chain is asked. The transaction
// field is a deterministic stand-in, and the body names mode "local" so nothing here
// can be read as proof of on-chain settlement.
async function localSettlement(
  config: DonateConfig,
  payload: PaymentPayload,
  paymentHash: string,
): Promise<SettlementResponse> {
  return {
    success: true,
    transaction: `0x${await sha256Hex(`${paymentHash}:x402-local`)}`,
    network: config.caip2,
    payer: payload.payload.authorization.from,
  };
}

// The 402 the x402 client reads: the challenge lives in the PAYMENT-REQUIRED header,
// and the body carries no quota values, thresholds, or prices beyond the offer itself.
function challenge(requestId: string, requiredHeader: string, responseHeader?: string): Response {
  const response = jsonResponse(requestId, {
    error: { code: "payment_required", message: ERRORS.payment_required.message },
  }, 402);
  response.headers.set("PAYMENT-REQUIRED", requiredHeader);
  if (responseHeader !== undefined) response.headers.set("PAYMENT-RESPONSE", responseHeader);
  return response;
}

function paymentUnavailable(requestId: string, log: string): Response {
  console.error(JSON.stringify({ message: log, route: ROUTE, request_id: requestId }));
  const response = errorResponse(requestId, "payment_unavailable");
  response.headers.set("Retry-After", RETRY_AFTER_SECONDS);
  return response;
}

// Flag off: the same 404 the app's notFound handler gives a JSON caller today.
function unknownRoute(c: PageCtx, requestId: string): Response {
  const response = errorResponse(requestId, "not_found");
  const rawPolicy = c.env.POLICY;
  const origin = parsePolicy(typeof rawPolicy === "string" ? rawPolicy : undefined)?.site_origin ?? new URL(c.req.url).origin;
  response.headers.set("link", helpLinkHeader(origin));
  return response;
}
