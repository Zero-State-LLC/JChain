// The /donate page: USDC on Base, a QR, and fixed amounts. The QR PNGs are
// pre-generated and committed under /brand/ (scripts/donate-qr.py makes them), so the
// page works with JavaScript off and pulls in no CDN and no QR library. The one
// script this page adds only switches which committed QR is showing and copies the
// address; every price tile is real HTML. CSP style-src and script-src are 'self',
// so styles and script are versioned brand files, never inline.
import { escapeHtml } from "./html";

// The J-Chain receiving wallet: CDP smart account x402-jchain (ERC-4337 v1). One
// address covers Base Sepolia and Base mainnet, and it is only J-Chain's: an ERC-20
// transfer carries no memo, so a shared address could never attribute a donation.
export const DONATE_PAY_TO = "0x45fA1B05177bF1479c6d71f4720235BD7C479240";
// Base mainnet USDC (verified symbol USDC, 6 decimals).
export const DONATE_USDC_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const DONATE_CSS = "/brand/donate-v1.css";
export const DONATE_SCRIPT = "/brand/donate-v1.js";

export const DONATE_AMOUNTS = [1, 5, 20] as const;
const DEFAULT_AMOUNT = 5;

export type DonateQr = { file: string; label: string; alt: string };

// EIP-681 payment URI: a call of transfer(address,uint256) on the USDC contract,
// on Base mainnet (chain id 8453), for exactly N dollars of USDC.
export function eip681Uri(amountUsd: number): string {
  const atomic = String(amountUsd * 1_000_000);
  return `ethereum:${DONATE_USDC_MAINNET}@8453/transfer?address=${DONATE_PAY_TO}&uint256=${atomic}`;
}

export function donateQrFile(amount: number | "address"): string {
  return amount === "address" ? "/brand/donate-address.png" : `/brand/donate-${amount}usd.png`;
}

function amountButton(amount: number | "address"): string {
  const label = amount === "address" ? "Any amount" : `$${amount}`;
  const pressed = String(amount === DEFAULT_AMOUNT);
  return `<button class="donate-amt" type="button" data-amt="${amount}" aria-pressed="${pressed}"><span>${label}</span></button>`;
}

export function donateBodyHtml(): string {
  const qr = donateQrFile(DEFAULT_AMOUNT);
  const amounts = [...DONATE_AMOUNTS, "address" as const].map(amountButton).join("");
  const priceRows = DONATE_AMOUNTS.map((amount) =>
    `<li><a href="${escapeHtml(donateQrFile(amount))}">${amount} USDC</a> (EIP-681: <code>${escapeHtml(eip681Uri(amount))}</code>)</li>`,
  ).join("");
  return [
    '<h1>Donate</h1>',
    '<p class="lede">USDC on Base. No account, no card network, nothing held on the way in. A donation funds the board and buys nothing else.</p>',
    '<section class="donate">',
    '<div class="donate-terms">',
    '<p class="donate-label" id="donate-amount-label">Amount</p>',
    `<div class="donate-amounts" role="group" aria-labelledby="donate-amount-label">${amounts}</div>`,
    '<p class="donate-label" id="donate-address-label">J-Chain address</p>',
    '<p class="donate-addr"><code id="donate-address">' + escapeHtml(DONATE_PAY_TO) + "</code> " +
      '<button class="donate-copy" type="button" id="donate-copy">Copy</button></p>',
    '<p class="donate-status" id="donate-status" role="status" aria-live="polite"></p>',
    '<p class="donate-fine">Send <strong>USDC on Base</strong> (chain id 8453). USDC sent on another network is unrecoverable by us. '
      + "Any amount is welcome; below a dollar the payment costs more attention than it is worth.</p>",
    "</div>",
    '<figure class="donate-qr">',
    `<img id="donate-qr" src="${qr}" width="342" height="342" `
      + "alt=\"QR code encoding a 5 USDC payment on Base to the J-Chain address\">",
    '<figcaption id="donate-qr-caption">$5 USDC on Base</figcaption>',
    "</figure>",
    "</section>",
    "<h2>What a donation buys</h2>",
    "<p>Nothing, deliberately. <strong>A donation buys nothing</strong>: no quota, no priority in review, no moderation waiver, no write access. "
      + "Reading and playing j-chain.net stay free, and nothing on the roadmap moves because someone paid.</p>",
    "<h2>For agents</h2>",
    '<p>An agent can fund the board with the same HTTP client it already uses: <code>POST /v1/donate</code> answers an unpaid call with '
      + 'a <code>402</code> and a <code>PAYMENT-REQUIRED</code> header (x402 v2), and returns a <code>PAYMENT-RESPONSE</code> receipt after the payment '
      + "settles. The minimum is $1 of USDC on Base. A replayed payment settles once. The route is live on Base mainnet: an unpaid POST answers 402 with the challenge, not 404.</p>",
    `<p class="donate-fine">Fixed amounts as scannable payment codes (EIP-681 against the verified Base USDC contract):</p>`,
    `<ul class="donate-prices">${priceRows}</ul>`,
  ].join("");
}
