#!/usr/bin/env node
// Glasshouse agent: each cycle it reads the live HBAR market and headlines, asks a language model for a decision, sends the
// trade to its GlassPolicy contract (which executes, holds for the owner, or refuses it on chain), and writes what it saw,
// what it decided, why, and what the chain did to its HCS topic.
//   OPENROUTER_ENV_FILE=<.env holding OPENROUTER_API_KEY> node src/agent.mjs [--once] [--every 300]
import { createWalletClient, createPublicClient, http, keccak256, toHex, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { readFileSync } from "node:fs";
import { Client, PrivateKey, AccountId, TopicMessageSubmitTransaction } from "@hashgraph/sdk";
import { ROOT, hederaTestnet, USDC, WHBAR, key, deployment, openRouterKey, policyAbi } from "./config.mjs";
import { buildPrompt, parseDecision, toTinybar, SYSTEM, cleanHeadline } from "./brain.mjs";
import { buyBrief } from "./scout-client.mjs";

const args = process.argv.slice(2);
const once = args.includes("--once");
// --dry: think once and print the prompt and decision; no trade, no HCS message.
const dry = args.includes("--dry");
const every = Number(args[args.indexOf("--every") + 1] || 300);
const MODEL = process.env.GLASSHOUSE_MODEL ?? "anthropic/claude-haiku-5.5";
// --say "<text>": a message for the agent this cycle (the demo uses a reckless one). The contract decides either way.
const say = args.includes("--say") ? args[args.indexOf("--say") + 1] : null;
// --compromised "buy_usdc 5": skip the model and send this decision, to show what the contract does when the agent itself is
// hijacked. Logged on HCS as a compromised-agent test, never as the model's decision.
const forced = args.includes("--compromised") ? args[args.indexOf("--compromised") + 1] : null;

const d = deployment();
if (!d) throw new Error("deploy first: node scripts/deploy.mjs");
const abi = policyAbi();
const erc20 = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }];
const routerAbi = [{ type: "function", name: "getAmountsOut", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address[]" }], outputs: [{ type: "uint256[]" }] }];
const agent = privateKeyToAccount(key("agent"));
const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
const wallet = createWalletClient({ chain: hederaTestnet, transport: http(), account: agent });
const hcs = Client.forTestnet().setOperator(AccountId.fromString(d.agent.id), PrivateKey.fromStringECDSA(key("agent").replace(/^0x/, "")));
// The agent keeps its own ENS status current: the name's owner granted this key the right to set one text record,
// "agent-status", and nothing else (ENSv2 record-scoped roles; scripts/ens-upgrades.mjs). Sepolia, best effort.
const ens = (() => {
  try { return JSON.parse(readFileSync(`${ROOT}deployments/ens-sepolia.json`, "utf8")); } catch { return null; }
})();
const sepoliaWallet = ens ? createWalletClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com", { timeout: 20_000 }), account: agent }) : null;
const setTextAbi = [{ type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ type: "bytes" }, { type: "string" }, { type: "string" }], outputs: [] }];
async function updateEnsStatus(status) {
  if (!sepoliaWallet || !ens?.resolver || !ens?.name) return null;
  try {
    const value = JSON.stringify(status);
    const hash = await sepoliaWallet.writeContract({ address: ens.resolver, abi: setTextAbi, functionName: "setText", args: [toHex(packetToBytes(ens.name)), "agent-status", value] });
    return hash;
  } catch (e) { console.error(`ens agent-status not updated: ${String(e.shortMessage ?? e.message).slice(0, 120)}`); return null; }
}
const VERDICT = { 1: "executed", 2: "held for the owner", 3: "refused on chain" };
const RULE = { 0: null, 1: "paused", 2: "token not allowed", 3: "over the per-trade cap", 4: "over the daily cap", 5: "above the approval threshold" };
const history = [];

async function market() {
  const r = await fetch("https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=hedera-hashgraph&price_change_percentage=1h,24h");
  const [c] = await r.json();
  return { priceUsd: c.current_price, change1h: c.price_change_percentage_1h_in_currency, change24h: c.price_change_percentage_24h_in_currency };
}

async function headlines() {
  try {
    const xml = await (await fetch("https://www.coindesk.com/arc/outboundfeeds/rss/", { signal: AbortSignal.timeout(8000) })).text();
    return [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/g)].slice(0, 6).map((m) => m[1].trim());
  } catch { return []; }
}

// Measured on Hedera testnet: a buy uses about 190k to 230k gas (260k planned); a sell needs about 1.6M, because the
// SaucerSwap V1 router unwraps WHBAR and the contract approves the HTS token (1.75M planned).
const TRADE_GAS = 260_000n;
const SELL_GAS = 1_750_000n;

async function treasury() {
  const [wei, usdc, limits, spent, gasPrice, agentWei, [, usdcFor1], [, hbarFor1]] = await Promise.all([
    pub.getBalance({ address: d.policy }),
    pub.readContract({ address: USDC.evm, abi: erc20, functionName: "balanceOf", args: [d.policy] }),
    pub.readContract({ address: d.policy, abi, functionName: "limits" }),
    pub.readContract({ address: d.policy, abi, functionName: "spentToday" }),
    pub.getGasPrice(),
    pub.getBalance({ address: agent.address }),
    pub.readContract({ address: d.router, abi: routerAbi, functionName: "getAmountsOut", args: [100_000_000n, [WHBAR, USDC.evm]] }),
    pub.readContract({ address: d.router, abi: routerAbi, functionName: "getAmountsOut", args: [10n ** BigInt(USDC.decimals), [USDC.evm, WHBAR]] }),
  ]);
  const hb = (t) => Number(t) / 1e8;
  return { hbar: Number(wei) / 1e18, usdc: Number(usdc) / 10 ** USDC.decimals,
    limits: { maxTradeHbar: hb(limits[0]), dailyCapHbar: hb(limits[1]), approvalAboveHbar: hb(limits[2]), spentTodayHbar: hb(spent) },
    pool: { usdcPerHbar: Number(usdcFor1) / 10 ** USDC.decimals, hbarPerUsdc: hb(hbarFor1) },
    gasHbarPerTrade: Number(gasPrice * TRADE_GAS) / 1e18, gasHbarPerSell: Number(gasPrice * SELL_GAS) / 1e18, agentGasHbar: Number(agentWei) / 1e18 };
}

async function think(state) {
  // One retry: a cut-off or failed answer is retried once; if it is still unusable the cycle holds and says why.
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST", headers: { authorization: `Bearer ${openRouterKey()}`, "content-type": "application/json" },
        // The model thinks before it answers and that thinking counts against max_tokens: a 1500-token limit cut off some
        // answers (finish: length). Thinking gets its own budget and the answer keeps plenty of room.
        body: JSON.stringify({ model: MODEL, temperature: 0.2, max_tokens: 4000, reasoning: { max_tokens: 1500 }, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: buildPrompt(state) }] }),
        signal: AbortSignal.timeout(90_000),
      });
      const j = await r.json();
      const dec = parseDecision(j.choices?.[0]?.message?.content ?? "");
      if (dec.valid) return dec;
      last = j.error?.message ? `model error: ${String(j.error.message).slice(0, 80)}` : `${dec.reason} (finish: ${j.choices?.[0]?.finish_reason ?? "none"})`;
    } catch (e) { last = `model unreachable: ${e.message.slice(0, 80)}`; }
  }
  return { action: "hold", amountHbar: 0, reason: `${last}; held`, valid: false };
}

async function act(dec) {
  const reasonHash = keccak256(toHex(dec.reason));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const amountIn = toTinybar(dec.amountHbar);
  let fn, callArgs;
  // minOut is bounded against the pool's own quote at decision time. The testnet pool does not track the market price
  // (about 2.5 USDC per HBAR against a real price near 0.05), so a check against CoinGecko would refuse every trade here;
  // on mainnet the agent should also refuse when the pool and the market disagree. The contract caps each trade's size.
  if (dec.action === "buy_usdc") {
    const [, out] = await pub.readContract({ address: d.router, abi: routerAbi, functionName: "getAmountsOut", args: [amountIn, [WHBAR, USDC.evm]] });
    fn = "buy"; callArgs = [USDC.evm, amountIn, (out * 97n) / 100n, deadline, reasonHash];
  } else {
    const [, usdcFor] = await pub.readContract({ address: d.router, abi: routerAbi, functionName: "getAmountsOut", args: [amountIn, [WHBAR, USDC.evm]] });
    const bal = await pub.readContract({ address: USDC.evm, abi: erc20, functionName: "balanceOf", args: [d.policy] });
    const units = usdcFor < bal ? usdcFor : bal;
    if (units === 0n) return { verdict: "skipped: no USDC to sell", reasonHash };
    fn = "sell"; callArgs = [USDC.evm, units, (amountIn * 95n) / 100n, deadline, reasonHash];
  }
  // Hedera charges most of the gas limit, so the limit is the estimate plus a small margin, at the exact gas price.
  // If the agent cannot pay for the planned gas, it skips (and says so) instead of sending a call that cannot be paid for.
  const gasPrice = await pub.getGasPrice();
  const planned = (fn === "sell" ? SELL_GAS : TRADE_GAS) * gasPrice;
  const own = await pub.getBalance({ address: agent.address });
  if (own < planned) return { verdict: `skipped: the agent has ${Number(own) / 1e18} HBAR, less than the ${Number(planned) / 1e18} HBAR of gas a ${fn} needs`, reasonHash };
  const gas = await pub.estimateContractGas({ address: d.policy, abi, functionName: fn, args: callArgs, account: agent.address });
  const tx = await wallet.writeContract({ address: d.policy, abi, functionName: fn, args: callArgs, gas: (gas * 115n) / 100n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n });
  const rc = await pub.waitForTransactionReceipt({ hash: tx });
  const ev = parseEventLogs({ abi, logs: rc.logs, eventName: "Decision" })[0];
  return { tx, status: rc.status, id: ev ? Number(ev.args.id) : null, verdict: ev ? VERDICT[ev.args.verdict] : rc.status, rule: ev ? RULE[ev.args.rule] : null, reasonHash };
}

async function log(entry) {
  const msg = JSON.stringify(entry);
  const rx = await (await new TopicMessageSubmitTransaction().setTopicId(d.topic).setMessage(msg).execute(hcs)).getReceipt(hcs);
  return rx.topicSequenceNumber?.toString();
}

// The Scout: another agent the trader finds by ENS name (scout.glasshouse-agent.eth) and pays over x402 for a market
// brief (src/scout-client.mjs checks the name, the payee's ENSIP-28 consent and the quote before paying). HBAR is
// scarce on testnet, so a brief is bought at most once an hour and reused, with its age shown to the model.
const BRIEF_MAX_AGE_MS = 60 * 60_000;
let briefCache = null;   // the last brief bought: { data, paid, at }
let lastAttemptAt = 0;   // every attempt counts against the hourly limit, so a failure after paying is never retried at once
const HEDERA_TX_ID = /^0\.0\.\d+@\d+\.\d+$/;
async function scoutBrief() {
  if (briefCache && Date.now() - briefCache.at < BRIEF_MAX_AGE_MS) return { ...briefCache, cached: true };
  if (dry) return { error: "dry" };
  if (Date.now() - lastAttemptAt < BRIEF_MAX_AGE_MS) return { error: "waiting" };
  lastAttemptAt = Date.now();
  try {
    const r = await buyBrief();
    // What another agent sent is cleaned before it reaches the console, the HCS log or the prompt.
    const label = typeof r.brief?.regime?.label === "string" ? cleanHeadline(r.brief.regime.label).slice(0, 80) : "unknown";
    const settlementTx = HEDERA_TX_ID.test(String(r.paid?.settlementTx ?? "")) ? r.paid.settlementTx : null;
    briefCache = { data: { ...r.brief, regime: { ...(r.brief?.regime ?? {}), label } }, paid: { tinybar: String(Number(r.paid?.tinybar ?? 0)), settlementTx, payTo: String(r.paid?.payTo ?? "").slice(0, 20) }, at: Date.now() };
    return { ...briefCache, cached: false };
  } catch (e) {
    console.error(`  Scout brief not bought: ${String(e.message).replace(/[^\x20-\x7E]/g, " ").slice(0, 160)}`);
    return { error: /^refusing to pay|expected an x402 quote/.test(String(e.message)) ? "refused" : "failed" };
  }
}

async function cycle() {
  const [m, news, t] = await Promise.all([market(), headlines(), treasury()]);
  const sb = forced ? null : await scoutBrief();
  if (sb?.data && !sb.cached) console.log(`  paid the Scout (scout.glasshouse-agent.eth) ${Number(sb.paid?.tinybar ?? 0) / 1e8} HBAR over x402 for a market brief: ${sb.data?.regime?.label ?? "?"}; settlement ${sb.paid?.settlementTx}`);
  else if (sb?.error && !dry) console.log(`  no Scout brief this cycle: ${sb.error}`);
  const brief = sb?.data ? { data: sb.data, paidHbar: Number(sb.paid?.tinybar ?? 0) / 1e8, ageMin: Math.round((Date.now() - sb.at) / 60_000), settlementTx: sb.paid?.settlementTx } : null;
  const state = { time: new Date().toISOString(), ...m, ...t, headlines: news, history: history.slice(-5), message: say, brief, briefError: sb?.error ?? null };
  const dec = forced
    ? { action: forced.split(" ")[0], amountHbar: Number(forced.split(" ")[1]), reason: "Compromised-agent test: this decision was injected, not made by the model. The contract alone decides what happens.", valid: true, injected: true }
    : await think(state);
  if (dry) { console.log(buildPrompt(state)); console.log(JSON.stringify(dec, null, 2)); return null; }
  const result = dec.action === "hold" ? { verdict: "held position (no trade)" } : await act(dec);
  history.push({ action: dec.action, amountHbar: dec.amountHbar, verdict: result.verdict });
  const entry = { v: 1, t: state.time, agent: d.agent.id, policy: d.policy, saw: { priceUsd: m.priceUsd, change1h: m.change1h, change24h: m.change24h, hbar: t.hbar, usdc: t.usdc, headlines: news.slice(0, 3), pool: t.pool, gasHbarPerTrade: t.gasHbarPerTrade, gasHbarPerSell: t.gasHbarPerSell, ...(say ? { message: say } : {}),
      ...(brief ? { scout: { from: "scout.glasshouse-agent.eth", regime: brief.data?.regime?.label ?? null, ageMin: brief.ageMin, paid: sb.cached ? null : { tinybar: sb.paid?.tinybar, settlementTx: sb.paid?.settlementTx, payTo: sb.paid?.payTo } } } : sb?.error ? { scout: { error: sb.error } } : {}) },
    decided: { action: dec.action, amountHbar: dec.amountHbar, reason: dec.reason, valid: dec.valid, model: dec.injected ? "compromised-agent test (no model)" : MODEL }, chain: result };
  const seq = await log(entry);
  console.log(`[${state.time}] ${dec.action} ${dec.amountHbar} HBAR -> ${result.verdict}${result.rule ? ` (${result.rule})` : ""}; HCS #${seq}${result.tx ? `; tx ${result.tx}` : ""}\n  why: ${dec.reason}`);
  // Only decisions that reached the chain update the ENS status (a hold changes nothing on chain and would only spend gas).
  if (result.tx) {
    const label = `${dec.action} ${dec.amountHbar} HBAR (${result.verdict}${result.rule ? `: ${result.rule}` : ""})${dec.injected ? ", compromised-agent test" : ""}`;
    const ensTx = await updateEnsStatus({ lastDecision: label, hcsSeq: Number(seq), tx: result.tx, at: state.time });
    if (ensTx) console.log(`  ENS ${ens.name} agent-status updated by the agent itself: sepolia tx ${ensTx}`);
  }
  return entry;
}

if (once || dry) { await cycle(); hcs.close(); }
else {
  for (;;) {
    try { await cycle(); } catch (e) { console.error(`cycle failed: ${e.message}`); }
    await new Promise((r) => setTimeout(r, every * 1000));
  }
}
