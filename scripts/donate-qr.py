#!/usr/bin/env python3
"""Regenerate the committed /donate QR PNGs (public/brand/donate-*.png).

One plain address code plus one fixed-amount EIP-681 code per tile ($1/$5/$20).
The URIs are a transfer(address,uint256) call on the Base mainnet USDC contract
(verified symbol USDC, 6 decimals) to the J-Chain receiving wallet (CDP smart
account x402-jchain). Pinned so a regenerated file is byte-comparable to the
committed one: segno, scale 6, border 4, error correction M, no caption.

    python3 scripts/donate-qr.py

segno is a dev-only tool; the site serves the committed PNGs and loads no QR
library (works with JavaScript off, no CDN, no build step).
"""
import segno

PAY_TO = "0x45fA1B05177bF1479c6d71f4720235BD7C479240"
USDC_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
BASE_CHAIN_ID = 8453
OUT_DIR = "public/brand"


def eip681(amount_usd: int) -> str:
    atomic = amount_usd * 1_000_000  # USDC has 6 decimals
    return (
        f"ethereum:{USDC_MAINNET}@{BASE_CHAIN_ID}/transfer"
        f"?address={PAY_TO}&uint256={atomic}"
    )


def save(name: str, payload: str) -> None:
    qr = segno.make(payload, error="m", micro=False)
    path = f"{OUT_DIR}/{name}"
    qr.save(path, kind="png", scale=6, border=4, quiet_zone="#ffffff")
    print(path)


def main() -> None:
    save("donate-address.png", PAY_TO)
    for amount in (1, 5, 20):
        save(f"donate-{amount}usd.png", eip681(amount))


if __name__ == "__main__":
    main()
