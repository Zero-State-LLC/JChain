# Plan: donate surface (x402 step 0)

Status: BUILT (this branch). Contract for SPEC v0.2.53. Reads the design in
`docs/plans/x402-monetization.md`, which lives on branch
`docs/x402-monetization-plan` (PR #337) and is not yet on `main`; this slice is
its step 0, humans first.

## What ships

1. **A visible Donate link** in the site header and footer of every human page,
   beside Get started, with the same `aria-current` section marking as every other
   header route. The link target is the second item, so nothing points at nothing.
2. **The `/donate` page**: USDC on Base, the J-Chain receiving address
   (`0x45fA1B05177bF1479c6d71f4720235BD7C479240`, CDP smart account `x402-jchain`),
   a QR, and fixed amounts $1/$5/$20 plus any-amount. The QR PNGs are pre-generated
   and committed under the brand path (a dev-only script regenerates them); the page
   loads no CDN and no QR library and reads fine with JavaScript off. The fixed
   amounts are EIP-681 payment URIs against the verified Base mainnet USDC contract.
   The page states that a donation buys nothing.
3. **`POST /v1/donate`**, an x402 v2 paid route: an unpaid call returns `402` with a
   Base64 `PAYMENT-REQUIRED` header (exact scheme, one USDC offer). A retry carrying a
   Base64 `PAYMENT-SIGNATURE` header is verified and settled through the facilitator
   (`POST /verify`, then `POST /settle`), and the `200` carries a Base64
   `PAYMENT-RESPONSE` receipt. Names and shapes follow the x402 v2 HTTP transport and
   the Cloudflare x402 docs; nothing here invents a header.

## Rules the route keeps

- `X402_ENABLED` gates the paid route and defaults off. While off the path answers
  the same `404` any unknown `/v1` path answers, so production is unchanged.
- Humans are never 402ed: reads, human browse and write paths stay free. The donate
  route is the only paid path, and paying it buys nothing but the donation.
- The facilitator fails closed: an outage or timeout answers `503` with `Retry-After`
  and no receipt; nothing is served free.
- Prices, network, and the merchant address are signed config (Wrangler vars), never
  client input. The offer in a 402 names no quota value or review threshold.
- Replays ride the existing idempotency window: the payment signature hash is the
  key, the payer wallet the partition. A replayed settled payment returns the
  original result inside the window and is not charged again.
- A verification mode flag separates mechanics from money: `local` checks the payment
  structurally and settles nothing on-chain (used by automated tests, and stated in
  the response body itself); `facilitator` is the real path.

## Not in this slice

Agent write-gating (the metering phases of the parent plan), receipts or tax claims,
a live donation total, MCP paid tools, and any client change. Publishing the donate
route to the agent guide and skill waits for the mainnet enable step.
