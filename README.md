# FLOP Voucher Helper

**Live:** https://kashyapjii.github.io/flop-voucher-helper/

A beginner-friendly, single-page helper for the **FLOP Testnet**:

1. **Connect wallet** – SubWallet / Talisman / polkadot{.js} browser extension (on mobile, open the page in SubWallet's in-app browser). Shows your spendable FLOP.
2. **See if you can spend** – reads the live miner list from `https://flopmesh.com/live` every 30 s (and your balance) and tells you, in plain words, whether a reliable miner fits your balance, then lists every miner you can afford so you pick one.
3. **Spend & earn vouchers** – shows the exact cost first ("This spends 12.5 FLOP → earns 12.5 vouchers"), asks you to confirm, then gives you a ready-made Google Colab script that runs one short paid inference session (`flop session run --via auto`) and the faucet refill. Optional **Auto-wait** checks every minute while the tab is open and alerts you when a miner fits — it never spends on its own.
4. **Claim faucet refill** – you sign the testnet agent claim with your wallet extension; the page sends it and watches your balance.

## Security
- This page **never asks for, accepts, or stores a seed phrase, private key or keystore.** All signing on the page happens in your wallet extension.
- The optional Colab script runs only in **your own** Colab. It asks for your seed with a hidden `getpass` prompt, turns it into a temporary encrypted keystore inside that notebook, checks it matches the wallet you connected, asks you to type `YES` before spending, and deletes the keystore at the end. Nothing is sent to this site.

## Why does the spend run in Colab and not in the browser?
Checked on 2026-12-03:
- Miner endpoints (`*.flopmesh.com` and most others) reject browser CORS preflights (HTTP 401, no `Access-Control-Allow-Origin`). The few that allow CORS (`*.flop.outcrop.vc`) don't allow the `x-flop-*` session-auth headers or expose `x-flop-session-challenge`, which the session protocol needs.
- The faucet's claim endpoint only allows its own site (`chat.flop.network`) to read replies. This page therefore sends the signed claim "blind" if needed, watches your balance, and gives you a one-line `curl` that re-sends the *same* claim (same nonce, so it can't pay twice) to see the faucet's exact answer.
- The HTTPS RPC blocks browsers; the WebSocket RPC (`wss://testnet.flop.network`) works.

## How it works
- Vouchers: on cooperative close the whole escrow goes to the miner and you earn Agent vouchers 1:1 with the FLOP spent. It is not refunded.
- Faucet rule: 1 FLOP on the first claim, then 10 FLOP refills after paid inference, at most 10 FLOP per wallet per rolling 24 h.
- Required escrow = max(miner minimum, network floor) for FLOPMesh miners; the network floor moves roughly between 9 and 29 FLOP.

## Build
Plain HTML/CSS + one bundled script (`app.js`) built from `src/` with esbuild:
```
npm i && npx esbuild src/main.js --bundle --minify --format=iife --target=es2020 --outfile=app.js
```
Served by GitHub Pages from the `main` branch root.

---
Testnet only · unofficial community tool · not financial advice · not affiliated with FLOP Labs.
