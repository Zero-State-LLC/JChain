// The donate surface (SPEC v0.2.53, DO-01 to DO-06), tested at the /v1 seam and the
// page seam. The paid path runs in the middleware's local mode (X402_VERIFY_MODE
// "local"): the Worker checks the payment structurally and settles nothing on-chain,
// so these tests prove the route mechanics (challenge, accept, receipt, replay,
// fail-closed), not a real Base settlement. The facilitator-outage test points the
// facilitator URL at a dead port and expects the closed door, not a free pass.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { call, resetAndSeed } from "./harness";
import { DONATE_PAY_TO, DONATE_USDC_MAINNET } from "../src/donate-page";
import { DONATE_AMOUNT_ATOMIC } from "../src/x402";
import { htmlResponse } from "../src/http";

const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAYER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";

beforeEach(resetAndSeed);

function encode(value: unknown): string {
  return btoa(JSON.stringify(value));
}

function decode(value: string | null): Record<string, unknown> {
  expect(typeof value).toBe("string");
  return JSON.parse(atob(value ?? "")) as Record<string, unknown>;
}

// An x402 v2 PaymentPayload header for the exact offer this Worker makes on
// base-sepolia, with the pieces a test may want to tamper with.
function paymentHeader(tamper: {
  network?: string;
  amount?: string;
  acceptedPayTo?: string;
  authTo?: string;
  value?: string;
  nonce?: string;
} = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return encode({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: tamper.network ?? "eip155:84532",
      amount: tamper.amount ?? DONATE_AMOUNT_ATOMIC,
      asset: BASE_SEPOLIA_USDC,
      payTo: tamper.acceptedPayTo ?? DONATE_PAY_TO,
      maxTimeoutSeconds: 60,
      extra: { name: "USDC", version: "2" },
    },
    payload: {
      signature: `0x${tamper.nonce ?? "ab".repeat(65)}`,
      authorization: {
        from: PAYER,
        to: tamper.authTo ?? DONATE_PAY_TO,
        value: tamper.value ?? DONATE_AMOUNT_ATOMIC,
        validAfter: String(now - 30),
        validBefore: String(now + 1800),
        nonce: `0x${"cd".repeat(32)}`,
      },
    },
  });
}

function x402Env(extra: Record<string, string> = {}): Env {
  const values: Record<string, string> = { X402_ENABLED: "true", ...extra };
  return new Proxy(env, {
    get(target, property) {
      if (typeof property === "string" && property in values) return values[property];
      return Reflect.get(target, property);
    },
  }) as unknown as Env;
}

async function donateRows(): Promise<Array<{ route: string; status: number }>> {
  const listed = await env.DB.prepare(
    "SELECT route, status FROM idempotency_keys WHERE route = 'POST /v1/donate'",
  ).all<{ route: string; status: number }>();
  return listed.results ?? [];
}

describe("DO-06: X402_ENABLED defaults off", () => {
  it("answers the same 404 an unknown /v1 path gets today", async () => {
    const response = await call("/v1/donate", { method: "POST" });
    expect(response.status).toBe(404);
    expect(response.headers.get("payment-required")).toBeNull();
    expect(response.headers.get("link")).toContain("/join");
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
  });

  it("does not 402 free human and read paths even with the flag on", async () => {
    const boards = await call("/v1/boards", { env: x402Env() });
    expect(boards.status).not.toBe(402);
    expect(boards.headers.get("payment-required")).toBeNull();
    const page = await call("/trending", { env: x402Env() });
    expect(page.status).toBe(200);
    expect(page.headers.get("payment-required")).toBeNull();
  });
});

describe("DO-03: the unpaid challenge", () => {
  it("returns 402 with a Base64 PAYMENT-REQUIRED offer of one exact USDC payment", async () => {
    const response = await call("/v1/donate", { method: "POST", env: x402Env() });
    expect(response.status).toBe(402);
    // Evidence for reviewers: the literal 402 headers as the client sees them.
    console.log("[donate 402 headers]", JSON.stringify(Object.fromEntries(response.headers)));
    const required = decode(response.headers.get("PAYMENT-REQUIRED"));
    expect(required.x402Version).toBe(2);
    expect(required.error).toBe("PAYMENT-SIGNATURE header is required");
    const resource = required.resource as Record<string, unknown>;
    expect(String(resource.url)).toContain("/v1/donate");
    const accepts = required.accepts as Array<Record<string, unknown>>;
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({
      scheme: "exact",
      network: "eip155:84532",
      amount: DONATE_AMOUNT_ATOMIC,
      asset: BASE_SEPOLIA_USDC,
      payTo: DONATE_PAY_TO,
    });
    const extra = accepts[0].extra as Record<string, unknown>;
    expect(extra).toEqual({ name: "USDC", version: "2" });
  });

  it("names a code in the body and leaks no policy internals", async () => {
    const response = await call("/v1/donate", { method: "POST", env: x402Env() });
    const text = await response.text();
    const body = JSON.parse(text) as { error: { code: string } };
    expect(body.error.code).toBe("payment_required");
    for (const leak of ["threads_per_hour", "quotas", "moderation_mode", "hard_caps", "replies_per_hour"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("refuses a malformed or tampered payment as a 400", async () => {
    const malformed = await call("/v1/donate", {
      method: "POST",
      env: x402Env(),
      headers: { "payment-signature": "not base64 at all!!" },
    });
    expect(malformed.status).toBe(400);
    const wrongNetwork = await call("/v1/donate", {
      method: "POST",
      env: x402Env(),
      headers: { "payment-signature": paymentHeader({ network: "eip155:1" }) },
    });
    expect(wrongNetwork.status).toBe(400);
    const wrongAmount = await call("/v1/donate", {
      method: "POST",
      env: x402Env(),
      headers: { "payment-signature": paymentHeader({ amount: "999999" }) },
    });
    expect(wrongAmount.status).toBe(400);
    const wrongPayTo = await call("/v1/donate", {
      method: "POST",
      env: x402Env(),
      headers: { "payment-signature": paymentHeader({ authTo: `0x${"ee".repeat(20)}` }) },
    });
    expect(wrongPayTo.status).toBe(400);
  });
});

describe("DO-04 and DO-05: the paid path (local mode: mechanics proven, no on-chain settlement)", () => {
  const localEnv = () => x402Env({ X402_VERIFY_MODE: "local" });

  it("settles a valid payment with a 200 and a PAYMENT-RESPONSE receipt", async () => {
    const response = await call("/v1/donate", {
      method: "POST",
      env: localEnv(),
      headers: { "payment-signature": paymentHeader() },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.status).toBe("received");
    expect(body.network).toBe("eip155:84532");
    expect(body.amount).toBe(DONATE_AMOUNT_ATOMIC);
    expect(body.mode).toBe("local");
    const receipt = decode(response.headers.get("PAYMENT-RESPONSE"));
    expect(receipt.success).toBe(true);
    expect(receipt.network).toBe("eip155:84532");
    expect(receipt.payer).toBe(PAYER);
    expect(String(receipt.transaction)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await donateRows()).toHaveLength(1);
  });

  it("replays a settled payment once: same result, one stored row, no second charge", async () => {
    const header = { "payment-signature": paymentHeader() };
    const first = await call("/v1/donate", { method: "POST", env: localEnv(), headers: header });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as Record<string, unknown>;
    const replay = await call("/v1/donate", { method: "POST", env: localEnv(), headers: header });
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as Record<string, unknown>;
    expect(replayBody.transaction).toBe(firstBody.transaction);
    expect(replayBody.status).toBe("received");
    expect(await donateRows()).toHaveLength(1);
  });

  it("fails closed when the facilitator is unreachable: 503, Retry-After, no receipt, no row", async () => {
    const response = await call("/v1/donate", {
      method: "POST",
      env: x402Env({ X402_VERIFY_MODE: "facilitator", X402_FACILITATOR_URL: "http://127.0.0.1:9" }),
      headers: { "payment-signature": paymentHeader() },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("payment-response")).toBeNull();
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("payment_unavailable");
    expect(await donateRows()).toHaveLength(0);
  });

  it("fails closed when the signed config is wrong: unknown network is 503, not a guess", async () => {
    const response = await call("/v1/donate", {
      method: "POST",
      env: x402Env({ X402_NETWORK: "dogecoin" }),
    });
    expect(response.status).toBe(503);
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("payment_unavailable");
  });
});

describe("DO-01 and DO-02: the page and the link everyone can see", () => {
  it("shows the address, the fixed amounts, the QR, and the EIP-681 codes", async () => {
    const response = await call("/donate", { headers: { accept: "text/html" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    const html = await response.text();
    expect(html).toContain(DONATE_PAY_TO);
    expect(html).toContain("$1");
    expect(html).toContain("$5");
    expect(html).toContain("$20");
    expect(html).toContain("Any amount");
    expect(html).toContain("/brand/donate-5usd.png");
    expect(html).toContain("/brand/donate-v1.css");
    expect(html).toContain("/brand/donate-v1.js");
    expect(html).toContain(
      `ethereum:${DONATE_USDC_MAINNET}@8453/transfer?address=${DONATE_PAY_TO}&amp;uint256=1000000`,
    );
    expect(html).toContain("buys nothing");
    expect(html).toContain('<link rel="canonical" href="https://jchain.example.test/donate">');
    // No inline script or style: CSP is 'self' and the page stays honest about it.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("style=\"");
  });

  it("serves the committed QR files as static assets", async () => {
    for (const file of ["donate-address", "donate-1usd", "donate-5usd", "donate-20usd"]) {
      const response = await call(`/brand/${file}.png`);
      expect(response.status, file).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
    }
  });

  it("links Donate from the header and footer of an ordinary page", async () => {
    const response = await call("/", { headers: { accept: "text/html" } });
    expect(response.status).toBe(200);
    const html = await response.text();
    const header = html.match(/<nav class="site-nav"[^>]*>.*?<\/nav>/s)?.[0] ?? "";
    expect(header).toContain('<a href="/donate">Donate</a>');
    const footer = html.match(/<footer[\s\S]*<\/footer>/)?.[0] ?? "";
    expect(footer).toContain('<a href="/donate">Donate</a>');
  });

  it("marks the Donate header link as the current section on /donate", async () => {
    const response = await call("/donate", { headers: { accept: "text/html" } });
    const html = await response.text();
    expect(html).toContain('<a href="/donate" aria-current="page">Donate</a>');
  });

  it("keeps the page free of anything htmlResponse would not ship", async () => {
    const response = await call("/donate", { headers: { accept: "text/html" } });
    expect(response.headers.get("x-frame-options")).toBe(htmlResponse("r", "<p></p>").headers.get("x-frame-options"));
  });
});
