// x402 v2 wire protocol for the donate route (docs/plans/x402-monetization.md).
// Three headers, each Base64-encoded JSON, exactly as the x402 v2 HTTP transport
// (specs/transports-v2/http.md) and the Cloudflare x402 docs define them:
//   PAYMENT-REQUIRED  server -> client, on the 402: what the resource costs
//   PAYMENT-SIGNATURE client -> server, on the retry: the signed payment
//   PAYMENT-RESPONSE  server -> client, on the outcome: settlement confirmation
// Prices, network, and the merchant address come from signed config (wrangler
// vars), never from client input. A facilitator outage fails closed: nothing is
// served free.

export const X402_VERSION = 2;
// A donation minimum of $1 in USDC atomic units (6 decimals). Below a dollar the
// facilitator fee and human attention cost more than the donation is worth.
export const DONATE_AMOUNT_ATOMIC = "1000000";
export const DONATE_RESOURCE_DESCRIPTION = "Fund j-chain.net with USDC on Base. A donation buys nothing.";
const MAX_PAYMENT_BYTES = 16_384;
const FACILITATOR_TIMEOUT_MS = 8_000;

// USDC per network (verified contracts), keyed by the X402_NETWORK var value.
// The EIP-712 domain is per-network too: `extra.name` must be the token
// contract's domain name — what a client hashes for the EIP-3009
// transferWithAuthorization signature — not the ticker. Base mainnet USDC
// signs under "USD Coin"; Base Sepolia under "USDC". A mainnet offer that
// advertises "USDC" yields a well-formed signature that recovers wrong and is
// silently rejected by the contract. Both are version "2".
const NETWORKS: Record<string, { caip2: string; usdc: string; domain: { name: string; version: string } }> = {
  "base-sepolia": {
    caip2: "eip155:84532",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    domain: { name: "USDC", version: "2" },
  },
  "base": {
    caip2: "eip155:8453",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    domain: { name: "USD Coin", version: "2" },
  },
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_DATA = /^0x[0-9a-fA-F]+$/;
const ATOMIC = /^[0-9]+$/;

export type PaymentRequirements = {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
};

export type PaymentPayload = {
  x402Version: number;
  accepted: PaymentRequirements;
  payload: {
    signature: string;
    authorization: {
      from: string;
      to: string;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: string;
    };
  };
};

export type SettlementResponse = {
  success: boolean;
  transaction: string;
  network: string;
  payer: string;
  errorReason?: string;
};

export type DonateConfig = {
  payTo: string;
  network: string;
  caip2: string;
  asset: string;
  amount: string;
  domain: { name: string; version: string };
  facilitatorUrl: string;
  // "facilitator" verifies and settles through the facilitator; "local" checks the
  // payment structurally and settles without any chain call. Local mode proves the
  // route mechanics, never a real on-chain settlement.
  verifyMode: "facilitator" | "local";
};

export function x402Enabled(env: Env): boolean {
  const flag: string | undefined = env.X402_ENABLED;
  return flag === "true";
}

// null when the config is missing or unknown: the caller fails closed, it never
// guesses a network or an address.
export function donateConfig(env: Env): DonateConfig | null {
  const network = env.X402_NETWORK ?? "base";
  const known = NETWORKS[network];
  const payTo = env.X402_PAY_TO;
  if (known === undefined || typeof payTo !== "string" || !ADDRESS.test(payTo)) return null;
  const mode: string = env.X402_VERIFY_MODE ?? "facilitator";
  if (mode !== "facilitator" && mode !== "local") return null;
  return {
    payTo,
    network,
    caip2: known.caip2,
    asset: known.usdc,
    amount: DONATE_AMOUNT_ATOMIC,
    domain: known.domain,
    facilitatorUrl: (env.X402_FACILITATOR_URL ?? "https://facilitator.payai.network").replace(/\/+$/, ""),
    verifyMode: mode,
  };
}

// The PaymentRequired object for the 402. Amounts and addresses come from config;
// nothing here quotes a quota or a threshold the caller could read as policy.
export function paymentRequired(config: DonateConfig, resourceUrl: string) {
  const accepted: PaymentRequirements = {
    scheme: "exact",
    network: config.caip2,
    amount: config.amount,
    asset: config.asset,
    payTo: config.payTo,
    maxTimeoutSeconds: 60,
    extra: config.domain,
  };
  return {
    x402Version: X402_VERSION,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url: resourceUrl, description: DONATE_RESOURCE_DESCRIPTION, mimeType: "application/json" },
    accepts: [accepted],
  };
}

export function encodePaymentHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export type PaymentDecode =
  | { ok: true; payload: PaymentPayload }
  | { ok: false; reason: string };

// Parse and structurally validate the PAYMENT-SIGNATURE header: Base64 JSON,
// version 2, and every field the exact scheme needs present and shaped right.
// Signature recovery is not done in the Worker: the facilitator verifies.
export async function decodePaymentSignature(header: string): Promise<PaymentDecode> {
  if (header.length === 0 || header.length > MAX_PAYMENT_BYTES * 2) return { ok: false, reason: "payment_too_large" };
  let json: string;
  try {
    const binary = atob(header);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    if (bytes.byteLength > MAX_PAYMENT_BYTES) return { ok: false, reason: "payment_too_large" };
    json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "payment_not_base64_json" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, reason: "payment_not_base64_json" };
  }
  if (!isRecord(parsed)) return { ok: false, reason: "payment_not_base64_json" };
  if (parsed.x402Version !== X402_VERSION) return { ok: false, reason: "payment_version_unsupported" };
  if (!isRecord(parsed.accepted)) return { ok: false, reason: "payment_missing_accepted" };
  if (!isRecord(parsed.payload)) return { ok: false, reason: "payment_missing_payload" };
  const signature = parsed.payload.signature;
  if (typeof signature !== "string" || !HEX_DATA.test(signature) || signature.length < 130) {
    return { ok: false, reason: "payment_bad_signature" };
  }
  const authorization = parsed.payload.authorization;
  if (!isRecord(authorization)) return { ok: false, reason: "payment_missing_authorization" };
  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  if (typeof from !== "string" || !ADDRESS.test(from)) return { ok: false, reason: "payment_bad_from" };
  if (typeof to !== "string" || !ADDRESS.test(to)) return { ok: false, reason: "payment_bad_to" };
  if (typeof value !== "string" || !ATOMIC.test(value)) return { ok: false, reason: "payment_bad_value" };
  if (typeof validAfter !== "string" || !ATOMIC.test(validAfter)) return { ok: false, reason: "payment_bad_valid_after" };
  if (typeof validBefore !== "string" || !ATOMIC.test(validBefore)) return { ok: false, reason: "payment_bad_valid_before" };
  if (typeof nonce !== "string" || !HEX_DATA.test(nonce)) return { ok: false, reason: "payment_bad_nonce" };
  return { ok: true, payload: parsed as unknown as PaymentPayload };
}

// The client's accepted terms must equal what this Worker offered, and the signed
// authorization must move at least that amount of the right token to the merchant.
export function paymentMatchesConfig(payload: PaymentPayload, config: DonateConfig, nowSeconds: number): boolean {
  const accepted = payload.accepted;
  if (accepted.scheme !== "exact") return false;
  if (accepted.network !== config.caip2) return false;
  if (accepted.asset.toLowerCase() !== config.asset.toLowerCase()) return false;
  if (accepted.payTo.toLowerCase() !== config.payTo.toLowerCase()) return false;
  if (accepted.amount !== config.amount) return false;
  // The client must echo the exact offer, EIP-712 domain included: a payment
  // signed under the wrong token domain recovers to the wrong address and the
  // contract would reject it silently, so refuse it at the door.
  if (accepted.extra?.name !== config.domain.name || accepted.extra.version !== config.domain.version) return false;
  const authorization = payload.payload.authorization;
  if (authorization.to.toLowerCase() !== config.payTo.toLowerCase()) return false;
  if (BigInt(authorization.value) < BigInt(config.amount)) return false;
  const validAfter = Number(authorization.validAfter);
  const validBefore = Number(authorization.validBefore);
  if (!Number.isFinite(validBefore) || validBefore <= nowSeconds) return false;
  if (!Number.isFinite(validAfter) || validAfter > nowSeconds + 300) return false;
  return true;
}

export type FacilitatorOutcome =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "rejected"; body: Record<string, unknown> }
  | { kind: "unavailable" };

// One facilitator call with a fixed budget. Any transport failure, timeout, or
// non-JSON answer is "unavailable": the caller fails closed and never serves free.
async function facilitatorCall(
  url: string,
  paymentPayload: PaymentPayload,
  fetchImpl: typeof fetch,
): Promise<FacilitatorOutcome> {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        x402Version: X402_VERSION,
        paymentPayload,
        paymentRequirements: paymentPayload.accepted,
      }),
      signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
    });
    if (!response.ok) return { kind: "unavailable" };
    const body = await response.json() as unknown;
    if (!isRecord(body)) return { kind: "unavailable" };
    return { kind: "ok", body };
  } catch {
    return { kind: "unavailable" };
  }
}

// POST /verify (section 7.1 of the v2 spec): read-only, never commits state.
export function verifyPayment(
  config: DonateConfig,
  payload: PaymentPayload,
  fetchImpl: typeof fetch,
): Promise<FacilitatorOutcome> {
  return facilitatorCall(`${config.facilitatorUrl}/verify`, payload, fetchImpl);
}

// POST /settle (section 7.2): broadcasts the pre-signed transfer. The facilitator
// holds no funds; the transfer is peer-to-merchant.
export function settlePayment(
  config: DonateConfig,
  payload: PaymentPayload,
  fetchImpl: typeof fetch,
): Promise<FacilitatorOutcome> {
  return facilitatorCall(`${config.facilitatorUrl}/settle`, payload, fetchImpl);
}

export function settlementFrom(body: Record<string, unknown>, config: DonateConfig, payer: string): SettlementResponse {
  return {
    success: body.success === true,
    transaction: typeof body.transaction === "string" ? body.transaction : "",
    network: typeof body.network === "string" ? body.network : config.caip2,
    payer: typeof body.payer === "string" ? body.payer : payer,
    ...(typeof body.errorReason === "string" ? { errorReason: body.errorReason } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
