// FLOP Voucher Helper — unofficial, testnet-only helper.
// Security: this page never asks for, accepts, or stores a seed phrase, private key or keystore.
// All signing goes through an injected Substrate wallet extension (SubWallet / polkadot{.js} / Talisman).
import { blake2b } from "@noble/hashes/blake2b";
import { base58 } from "@scure/base";
import { buildColabScript } from "./colab.js";

const APP_NAME = "FLOP Voucher Helper";
const RPC_WSS = ["wss://testnet.flop.network"]; // the https RPC blocks browsers (no CORS), so WSS only
const LIVE_URL = "https://flopmesh.com/live";
const FAUCET = "https://faucet.flop.network";
const CLAIM_PATH = "/v1/testnet/agent-claims";
const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const SCAN = "https://testnet.flopscan.io";
const GAS_BUFFER = 0.3;
const DECIMALS = 18n;
const SYSTEM_ACCOUNT_PREFIX = "26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9";

const $ = (id) => document.getElementById(id);
const state = {
  accounts: [], account: null, injector: null, balance: null, balanceRaw: null,
  live: null, liveAt: null, autoWait: false, allowThirdParty: false, lastClaim: null, timer: null,
};

// ---------- small helpers ----------
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n, d = 2) => (n == null || !isFinite(n) ? "–" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d }));
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
function setHTML(id, html) { const el = $(id); if (el) el.innerHTML = html; }
function msg(id, kind, text) { setHTML(id, text ? `<div class="note ${kind}">${text}</div>` : ""); }

function ss58Decode(address) {
  const data = base58.decode(address);
  if (data.length !== 35) throw new Error("bad address length");
  const prefix = data[0];
  if (prefix >= 64) throw new Error("unsupported address prefix");
  const body = data.slice(0, 33);
  const check = blake2b(new Uint8Array([...new TextEncoder().encode("SS58PRE"), ...body]), { dkLen: 64 });
  if (check[0] !== data[33] || check[1] !== data[34]) throw new Error("bad address checksum");
  return data.slice(1, 33);
}
function leU128(bytes, off) { let v = 0n; for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(bytes[off + i]); return v; }
function toFlop(raw) { return Number(raw / 10n ** (DECIMALS - 6n)) / 1e6; }

// ---------- RPC over WebSocket (patchy node: 60 s connect timeout, retries) ----------
let ws = null, wsReady = null, rpcId = 1; const pending = new Map();
function connect() {
  if (wsReady) return wsReady;
  wsReady = (async () => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const url = RPC_WSS[attempt % RPC_WSS.length];
      try {
        await new Promise((resolve, reject) => {
          const s = new WebSocket(url);
          const t = setTimeout(() => { try { s.close(); } catch {} reject(new Error("timeout")); }, 60000);
          s.onopen = () => { clearTimeout(t); ws = s; resolve(); };
          s.onerror = () => { clearTimeout(t); reject(new Error("socket error")); };
          s.onmessage = (ev) => {
            const m = JSON.parse(ev.data); const p = pending.get(m.id);
            if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
          };
          s.onclose = () => { ws = null; wsReady = null; for (const p of pending.values()) p.reject(new Error("connection closed")); pending.clear(); };
        });
        return;
      } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); }
    }
    wsReady = null; throw lastErr;
  })();
  return wsReady;
}
async function rpc(method, params = [], tries = 2) {
  for (let i = 0; ; i++) {
    try {
      await connect();
      return await new Promise((resolve, reject) => {
        const id = rpcId++; pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, jsonrpc: "2.0", method, params }));
        setTimeout(() => { if (pending.delete(id)) reject(new Error("timeout")); }, 30000);
      });
    } catch (e) { if (i >= tries) throw e; try { ws?.close(); } catch {} ws = null; wsReady = null; }
  }
}
async function readBalance(address) {
  const pk = ss58Decode(address);
  const key = "0x" + SYSTEM_ACCOUNT_PREFIX + hex(blake2b(pk, { dkLen: 16 })) + hex(pk);
  const res = await rpc("state_getStorage", [key]);
  if (!res) return { free: 0n, frozen: 0n, reserved: 0n };
  const b = Uint8Array.from(res.slice(2).match(/../g).map((h) => parseInt(h, 16)));
  return { free: leU128(b, 16), reserved: leU128(b, 32), frozen: leU128(b, 48) };
}

// ---------- friendly errors ----------
function friendly(err) {
  const s = String(err?.message ?? err ?? "");
  if (/Cancelled|Rejected by user|User rejected|cancel/i.test(s)) return "You cancelled the request in your wallet. Nothing happened.";
  if (/1015|rate.?limit|429/i.test(s)) return "The faucet is getting too many requests right now (Cloudflare limit). Please wait 30–60 minutes and try again.";
  if (/agent_daily_cap/.test(s)) return "This wallet already got its 10 FLOP in the last 24 hours. You can claim again once that day has passed.";
  if (/daily_cap/.test(s)) return "The faucet has handed out its whole daily budget. Try again later today.";
  if (/faucet_busy|signing_held/.test(s)) return "The faucet is busy. Nothing was paid. Try again in a few minutes.";
  if (/nonce_reused/.test(s)) return "That claim was already used. Tap “Claim refill” again for a fresh one.";
  if (/transfer_failed|transfer_preparation_failed/.test(s)) return "The faucet couldn't send the FLOP this time. Nothing was paid — try again.";
  if (/timeout|socket|connection closed/i.test(s)) return "The FLOP testnet node is slow right now. We'll keep retrying — tap Refresh in a minute.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(s)) return "Your browser couldn't reach that server (it may block websites like this one).";
  if (/checksum|address/i.test(s)) return "That wallet address doesn't look like a FLOP (Substrate) address.";
  return "Something went wrong: " + esc(s.slice(0, 160));
}

// ---------- Step 1: wallet ----------
async function waitForExtensions() {
  for (let i = 0; i < 20; i++) { if (Object.keys(window.injectedWeb3 || {}).length) return; await new Promise((r) => setTimeout(r, 150)); }
}
async function connectWallet() {
  msg("s1msg", "", ""); $("btnConnect").disabled = true; $("btnConnect").textContent = "Connecting…";
  try {
    await waitForExtensions();
    const names = Object.keys(window.injectedWeb3 || {}).filter((n) => typeof window.injectedWeb3[n]?.enable === "function");
    if (!names.length) {
      msg("s1msg", "warn", "No wallet found. Install <b>SubWallet</b>, <b>Talisman</b> or <b>polkadot{.js}</b> in this browser — or on your phone, open this page inside the <b>SubWallet app's browser</b>.");
      return;
    }
    const all = [];
    for (const n of names) {
      try {
        const inj = await window.injectedWeb3[n].enable(APP_NAME);
        const accs = await inj.accounts.get();
        for (const a of accs) {
          if (a.type && !["sr25519", "ed25519", "ecdsa"].includes(a.type)) continue;
          try { ss58Decode(a.address); } catch { continue; }
          if (a.genesisHash && a.genesisHash.toLowerCase() !== GENESIS) continue;
          all.push({ ...a, source: n, injector: inj });
        }
      } catch (e) { /* user declined one extension; try others */ }
    }
    if (!all.length) { msg("s1msg", "warn", "Your wallet didn't share any accounts. Open the wallet, allow this site, and make sure you have a Polkadot/Substrate account (not an Ethereum one)."); return; }
    state.accounts = all;
    const sel = $("acctSel");
    sel.innerHTML = all.map((a, i) => `<option value="${i}">${esc(a.name || "Account")} · ${short(a.address)} (${esc(a.source)})</option>`).join("");
    $("acctRow").hidden = false;
    selectAccount(0);
  } catch (e) { msg("s1msg", "err", friendly(e)); }
  finally { $("btnConnect").disabled = false; $("btnConnect").textContent = state.account ? "Reconnect wallet" : "Connect wallet"; }
}
async function selectAccount(i) {
  const a = state.accounts[i]; state.account = a; state.injector = a.injector;
  setHTML("acctAddr", `<a href="${SCAN}/account/${a.address}" target="_blank" rel="noopener">${esc(a.address)}</a>`);
  document.body.classList.add("connected");
  await refreshBalance();
}
async function refreshBalance() {
  if (!state.account) return;
  setHTML("bal", `<span class="muted">checking…</span>`);
  try {
    const b = await readBalance(state.account.address);
    state.balanceRaw = b; state.balance = toFlop(b.free > b.frozen ? b.free - b.frozen : 0n);
    setHTML("bal", `<b>${fmt(state.balance, 3)}</b> FLOP <span class="muted">spendable</span>`);
  } catch (e) { state.balance = null; setHTML("bal", `<span class="err-t">${friendly(e)}</span>`); }
  render();
}

// ---------- Step 2: miners ----------
async function loadLive() {
  try {
    const r = await fetch(LIVE_URL, { cache: "no-store" });
    if (!r.ok) throw new Error("live list HTTP " + r.status);
    state.live = await r.json(); state.liveAt = new Date();
  } catch (e) { msg("s2msg", "warn", "Couldn't load the live miner list: " + friendly(e)); }
  render();
}
function minerRows() {
  const live = state.live; if (!live) return [];
  const floor = Number(live.terms?.min_escrow_flop ?? 0);
  return (live.miners || []).map((m) => {
    const flopmesh = m.operator === "flopmesh" || /\.flopmesh\.com(?::\d+)?$/i.test(new URL(m.endpoint).host);
    const min = Number(m.minEscrowFlop ?? floor);
    const need = flopmesh ? Math.max(min, floor) : min;
    const usable = m.ready === true && !m.gasPaused && m.capacity_fits !== false;
    const afford = state.balance != null && state.balance >= need + GAS_BUFFER;
    const isM50 = /^https:\/\/m50\.flopmesh\.com/i.test(m.endpoint);
    return { ...m, flopmesh, need: Math.round(need * 100) / 100, usable, afford, isM50 };
  }).sort((a, b) => (b.flopmesh - a.flopmesh) || (b.usable - a.usable) || (a.need - b.need) || (b.isM50 - a.isM50));
}
function keyOf(r) { return r.miner + "|" + r.endpoint; }
function fitRows() {
  return minerRows().filter((r) => r.usable && r.afford && (r.flopmesh || state.allowThirdParty))
    .sort((a, b) => (b.flopmesh - a.flopmesh) || (b.isM50 - a.isM50) || (a.need - b.need));
}
function recommended() {
  const rows = fitRows();
  if (!rows.length) return null;
  const min = Math.min(...rows.map((r) => r.need));
  const cheapest = rows.filter((r) => r.need === min);
  return rows.find((r) => r.isM50) || cheapest.find((r) => r.flopmesh) || cheapest[0];
}
function pickMiner() {
  const rows = fitRows();
  if (!rows.length) return null;
  return rows.find((r) => keyOf(r) === state.selected) || recommended();
}

// ---------- render ----------
function render() {
  const rows = minerRows();
  const floor = state.live ? Number(state.live.terms?.min_escrow_flop) : null;
  const reliable = rows.filter((r) => r.flopmesh && r.usable);
  const cheapestReliable = reliable.length ? Math.min(...reliable.map((r) => r.need)) : null;
  // Step 2 summary
  if (state.live) {
    const pick = pickMiner();
    let s2;
    if (state.balance == null) s2 = `<div class="big">Reliable miners need <b>${fmt(cheapestReliable)}</b> FLOP right now.</div><div class="hint">Connect your wallet to see if you have enough.</div>`;
    else if (pick) { const n = fitRows().length; s2 = `<div class="big ok-t">✅ Yes! ${n} miner${n > 1 ? "s fit" : " fits"} your balance.</div><div class="hint">You have ${fmt(state.balance, 3)} FLOP. Pick one in step 3.</div>`; }
    else {
      const need = cheapestReliable;
      const why = need == null ? "No reliable miner is ready right now." :
        `You need about <b>${fmt(need + GAS_BUFFER)}</b> FLOP (${fmt(need)} + ${GAS_BUFFER} for fees) — you have ${fmt(state.balance, 3)}.`;
      s2 = `<div class="big warn-t">⏳ Not yet.</div><div class="hint">${why} Prices change often — turn on <b>Auto-wait</b> below and keep this tab open.</div>`;
    }
    setHTML("s2body", s2 + `<div class="tiny muted">Network minimum right now: ${fmt(floor)} FLOP · updated ${state.liveAt.toLocaleTimeString()}</div>`);
  }
  renderSpend();
  renderTable(rows);
}
function renderSpend() {
  const pick = pickMiner();
  const box = $("spendCost");
  if (!state.account) {
    const rel = minerRows().filter((r) => r.flopmesh && r.usable);
    const p = rel.length ? Math.min(...rel.map((r) => r.need)) : null;
    box.innerHTML = (p != null ? `At today's price this would spend <b>${fmt(p)} FLOP</b> → earn <b>${fmt(p)} vouchers</b>.<br>` : "") + `<span class="muted">Connect your wallet first (step 1).</span>`;
    $("btnSpend").disabled = true; return;
  }
  const list = $("minerPick");
  if (!pick) { list.innerHTML = ""; box.innerHTML = `<span class="muted">No miner fits your balance yet. Auto-wait will tell you when one does.</span>`; $("btnSpend").disabled = true; return; }
  const rec = recommended();
  list.innerHTML = `<div class="lbl">Choose a miner (all of these fit your ${fmt(state.balance, 3)} FLOP)</div>` + fitRows().map((r) => {
    const k = keyOf(r);
    return `<label class="pick ${k === keyOf(pick) ? "on" : ""}"><input type="radio" name="mp" value="${esc(k)}" ${k === keyOf(pick) ? "checked" : ""}> <span><b>${esc(r.name)}</b> · ${fmt(r.need)} FLOP${r === rec ? ` <span class="tag good">recommended</span>` : ""}${r.flopmesh ? "" : ` <span class="tag">less reliable</span>`}<br><span class="tiny muted mono">${esc(r.model)}</span></span></label>`;
  }).join("");
  list.querySelectorAll('input[name="mp"]').forEach((el) => { el.onchange = () => { state.selected = el.value; renderSpend(); }; });
  box.innerHTML = `This spends <b>${fmt(pick.need)} FLOP</b> → earns <b>${fmt(pick.need)} vouchers</b> <span class="muted">(+ ~0.02 FLOP network fee) on miner ${esc(pick.name)}</span>`;
  $("btnSpend").disabled = false;
  $("btnSpend").textContent = `Spend ${fmt(pick.need)} FLOP`;
}
function renderTable(rows) {
  const t = $("minerTable"); if (!t) return;
  t.innerHTML = `<tr><th>Miner</th><th>Endpoint</th><th>Model</th><th>Needs</th><th>Status</th></tr>` + rows.map((r) => {
    const status = !r.ready ? "not ready" : r.gasPaused ? "paused (gas)" : r.capacity_fits === false ? "full" : r.offerOnly ? "ready (offer only)" : "ready";
    return `<tr class="${r.afford && r.usable ? "afford" : ""} ${r.flopmesh ? "" : "third"}"><td>${esc(r.name)}${r.flopmesh ? "" : ` <span class="tag">less reliable</span>`}${r.isM50 ? ` <span class="tag good">most reliable</span>` : ""}</td><td class="mono">${esc(r.endpoint.replace("https://", ""))}</td><td class="mono">${esc(r.model)}</td><td>${fmt(r.need)}</td><td>${status}${r.afford && r.usable ? " · ✅ you can afford" : ""}</td></tr>`;
  }).join("");
}

// ---------- Step 3: spend (runs in the user's own Colab; browser→miner is blocked by CORS) ----------
function startSpend() {
  const pick = pickMiner(); if (!pick || !state.account) return;
  $("confirmText").innerHTML = `You're about to spend <b>${fmt(pick.need)} FLOP</b> on miner <b>${esc(pick.name)}</b> (${esc(pick.model)}).<br>All of it goes to the miner and you earn <b>${fmt(pick.need)} vouchers</b>. It is <b>not</b> refunded.<br><br>Your browser can't talk to miners directly (they block websites), so the spend runs in a free Google Colab notebook. We'll give you a ready-made script; it asks you to type <b>YES</b> once more before anything is spent.`;
  $("confirm").hidden = false;
  $("confirmYes").onclick = () => { $("confirm").hidden = true; showColab(pick); };
}
function showColab(pick) {
  const script = buildColabScript({ miner: pick.miner, name: pick.name, endpoint: pick.endpoint, model: pick.model, maxFlop: String(pick.need), address: state.account.address });
  $("colabCode").textContent = script; $("colabBox").hidden = false;
  $("colabBox").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- Auto-wait ----------
let alerted = false;
let ticking = false;
function tick() {
  if (ticking) return; ticking = true;
  loadLive().then(() => refreshBalance()).finally(() => { ticking = false; }).then(() => {
    if (state.autoWait && pickMiner() && !alerted) {
      alerted = true;
      $("autoBanner").hidden = false;
      document.title = "✅ A miner fits! — " + APP_NAME;
      try { if (Notification?.permission === "granted") new Notification(APP_NAME, { body: "A miner fits your balance. Open the tab to confirm." }); } catch {}
    }
  });
}

// ---------- Step 4: faucet ----------
async function loadLimits() {
  try {
    const r = await fetch(FAUCET + "/limits", { cache: "no-store" }); const j = await r.json();
    const f = j.faucet || {};
    setHTML("faucetStatus", f.status === "open" ? `<span class="ok-t">● Faucet is open</span>` : `<span class="warn-t">● Faucet is ${esc(f.status || "unknown")}</span>`);
  } catch { setHTML("faucetStatus", `<span class="muted">Faucet status unknown</span>`); }
}
function strHex(s) { return "0x" + hex(new TextEncoder().encode(s)); }
async function claim() {
  msg("s4msg", "", "");
  if (!state.account) { msg("s4msg", "warn", "Connect your wallet first (step 1)."); return; }
  const btn = $("btnClaim"); btn.disabled = true; btn.textContent = "Waiting for your wallet…";
  const address = state.account.address;
  const before = state.balance;
  try {
    const nonce = Date.now().toString();
    const message = ["flop-faucet-agent/v1", GENESIS, address, nonce].join("|");
    const { signature } = await state.injector.signer.signRaw({ address, data: strHex(message), type: "bytes" });
    if (!/^0x[0-9a-fA-F]{128,132}$/.test(signature)) throw new Error("wallet returned an unexpected signature");
    const body = JSON.stringify({ address, nonce, signature });
    state.lastClaim = { address, nonce, signature };
    btn.textContent = "Sending claim…";
    let res;
    try {
      res = await fetch(FAUCET + CLAIM_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error" });
    } catch (corsErr) {
      // The faucet only lets its own website read replies. Send it anyway (no reply visible) and watch the balance.
      try { await fetch(FAUCET + CLAIM_PATH, { method: "POST", mode: "no-cors", headers: { "Content-Type": "text/plain" }, body }); } catch {}
      showCurl(body);
      msg("s4msg", "info", "Claim sent ✉️ — but the faucet doesn't let this website read its answer, so we're watching your balance for 2 minutes instead…");
      const got = await watchBalance(before, 120);
      if (got > 0) msg("s4msg", "ok", `🎉 Your balance went up by <b>${fmt(got, 3)} FLOP</b>. Claim worked!`);
      else msg("s4msg", "warn", "No new FLOP arrived yet. The faucet may have refused it (already claimed in the last 24 h, or you haven't spent on inference since the last claim). To see the faucet's exact answer, run the one-line command below in any terminal or Colab — it re-sends the <i>same</i> claim, so you can't be paid twice.");
      return;
    }
    const text = await res.text(); let data = {}; try { data = JSON.parse(text); } catch {}
    if (res.ok && data.success) {
      msg("s4msg", "ok", `🎉 Faucet sent <b>${esc(data.amount)} FLOP</b>. <a href="${SCAN}/transactions/${esc(data.txHash)}" target="_blank" rel="noopener">View transaction</a>`);
      setTimeout(refreshBalance, 8000);
    } else {
      const ra = res.headers.get("retry-after");
      let t = friendly((data.reason || "") + " " + (data.error || text) + " " + res.status);
      const next = data.details?.nextEligibleAt || data.details?.nextFreeAt;
      if (next) t += ` <br>Next chance: <b>${new Date(next).toLocaleString()}</b>.`;
      else if (ra && /^\d+$/.test(ra)) t += ` <br>Try again in about <b>${Math.ceil(Number(ra) / 60)} min</b>.`;
      msg("s4msg", "err", t);
    }
  } catch (e) { msg("s4msg", "err", friendly(e)); }
  finally { btn.disabled = false; btn.textContent = "Claim refill"; }
}
async function watchBalance(before, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 10000));
    try { await refreshBalance(); if (before != null && state.balance != null && state.balance > before + 0.5) return state.balance - before; } catch {}
  }
  return 0;
}
function showCurl(body) {
  $("curlCode").textContent = `curl -sS -X POST ${FAUCET}${CLAIM_PATH} -H 'content-type: application/json' -d '${body}'`;
  $("curlBox").hidden = false;
}

// ---------- copy buttons, wiring ----------
function copyFrom(id, btn) {
  navigator.clipboard.writeText($(id).textContent).then(() => { const o = btn.textContent; btn.textContent = "Copied ✓"; setTimeout(() => (btn.textContent = o), 1500); });
}
window.addEventListener("DOMContentLoaded", () => {
  $("btnConnect").onclick = connectWallet;
  $("acctSel").onchange = (e) => selectAccount(Number(e.target.value));
  $("btnRefresh").onclick = () => { loadLive(); refreshBalance(); };
  $("btnSpend").onclick = startSpend;
  $("confirmNo").onclick = () => ($("confirm").hidden = true);
  $("autoWait").onchange = (e) => {
    state.autoWait = e.target.checked; alerted = false; $("autoBanner").hidden = true; document.title = APP_NAME;
    if (state.autoWait) { try { Notification?.requestPermission?.(); } catch {} }
    setHTML("autoHint", state.autoWait ? "On — checking every 30 s while this tab stays open. We'll never spend without your YES." : "");
  };
  $("thirdParty").onchange = (e) => { state.allowThirdParty = e.target.checked; render(); };
  $("btnClaim").onclick = claim;
  $("copyColab").onclick = (e) => copyFrom("colabCode", e.target);
  $("copyCurl").onclick = (e) => copyFrom("curlCode", e.target);
  $("autoBanner").onclick = () => { $("autoBanner").hidden = true; alerted = false; document.title = APP_NAME; $("step3").scrollIntoView({ behavior: "smooth" }); };
  loadLive(); loadLimits();
  state.timer = setInterval(tick, 30000);
});
