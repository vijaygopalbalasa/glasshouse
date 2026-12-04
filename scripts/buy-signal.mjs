#!/usr/bin/env node
// A separate buyer agent that knows only an ENS name. It finds the agent's paid endpoint in ENS (Sepolia, ENSv2), checks
// that the x402 quote pays the Hedera account the name vouches for, pays 0.05 HBAR, and reads the signal.
//   node scripts/buy-signal.mjs [glasshouse-agent.eth | https://.../signal]
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { key, accountIdOf, hederaTestnet, MIRROR } from "../src/config.mjs";
import { verifiedAccounts, readData, parsePaymentPreference, interopChainId } from "../src/ensip28.mjs";

const target = process.argv[2] ?? "glasshouse-agent.eth";
const ens = createPublicClient({
  chain: { ...sepolia, contracts: { ...sepolia.contracts, ensUniversalResolver: { address: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" } } },
  transport: http(process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com"),
});

const MAX_TINYBAR = 5_000_000n; // never pay more than 0.05 HBAR for a signal

const ok = (msg) => console.log(`  PASS  ${msg}`);
const hedera = createPublicClient({ chain: hederaTestnet, transport: http() });
const evmOf = async (id) => {
  const r = await fetch(`${MIRROR}/accounts/${id}`);
  if (!r.ok) throw new Error(`mirror node does not know account ${id}`);
  return (await r.json()).evm_address;
};

let url = target, vouched = null, consented = null, payeeEvm = null;
if (target.endsWith(".eth")) {
  console.log(`checking ${target} on Sepolia ENSv2 before paying anything`);
  url = await ens.getEnsText({ name: target, key: "agent-endpoint[x402]" });
  vouched = await ens.getEnsText({ name: target, key: "network.hedera.account" });
  if (!url || !vouched) throw new Error(`${target} has no agent-endpoint[x402] or network.hedera.account record`);
  ok(`ENS text agent-endpoint[x402] = ${url}`);
  ok(`ENS text network.hedera.account = ${vouched}`);

  // ENSIP-28: the account that gets paid must be listed by the name AND have signed its consent, unexpired.
  const accounts = await verifiedAccounts({
    client: ens, name: target, accountChainId: 296,
    hasCode: async (a) => ((await hedera.getCode({ address: a })) ?? "0x") !== "0x",
    verify1271: (td, signature) => hedera.verifyTypedData({ address: td.message.account, ...td, signature }),
  });
  for (const a of accounts) {
    if (!a.ok) throw new Error(`refusing to pay: ${target} lists ${a.account} on chain 296 but its consent is invalid (${a.reason})`);
    ok(`ENSIP-28 ${a.account} is listed by ${target} and signed its consent (${a.method}), valid until ${new Date(a.expiresAt * 1000).toISOString()}`);
  }
  if (!accounts.length) throw new Error(`refusing to pay: ${target} lists no accounts on chain 296 (ENSIP-28)`);
  consented = new Set(accounts.map((a) => a.account.toLowerCase()));

  // ENSIP-31: the name must say it accepts native HBAR on Hedera testnet (eip155:296).
  const prefs = parsePaymentPreference(await readData(ens, target, "payment-preference"));
  if (!prefs) throw new Error(`refusing to pay: ${target} has a malformed payment-preference record`);
  if (!prefs.includes(interopChainId(296))) throw new Error(`refusing to pay: ${target} does not list native HBAR on Hedera testnet in payment-preference`);
  ok(`ENSIP-31 payment-preference lists native HBAR on Hedera testnet (eip155:296): ${prefs.join(" ")}`);
}

if (!/^https:\/\//.test(url) && !/^http:\/\/localhost[:/]/.test(url)) throw new Error(`refusing a non-https endpoint: ${url}`);
const first = await fetch(url);
console.log(`without paying: HTTP ${first.status}`);
const quote = JSON.parse(Buffer.from(first.headers.get("payment-required") ?? "", "base64").toString() || "{}");
const payTo = quote.accepts?.[0]?.payTo;
console.log(`quote: ${Number(quote.accepts?.[0]?.amount ?? 0) / 1e8} HBAR to ${payTo} on ${quote.accepts?.[0]?.network}`);
if (vouched && payTo !== vouched) throw new Error(`refusing to pay: the quote pays ${payTo}, but ${target} vouches for ${vouched}`);
if (vouched) ok(`the quote pays ${payTo}, the Hedera account ${target} vouches for`);
if (consented) {
  const payToEvm = await evmOf(payTo);
  payeeEvm = payToEvm;
  if (!consented.has(payToEvm.toLowerCase())) throw new Error(`refusing to pay: ${payTo} (${payToEvm}) is not an account ${target} lists with a valid signed consent`);
  ok(`the quote's payee ${payTo} = ${payToEvm}, which is one of the consented accounts`);
}
if (quote.accepts?.[0]?.network === "hedera:testnet") ok("network is hedera:testnet");
if (BigInt(quote.accepts?.[0]?.amount ?? 0) <= MAX_TINYBAR) ok(`price is within the cap of ${Number(MAX_TINYBAR) / 1e8} HBAR`);

if (process.env.DRY_RUN) { console.log("DRY_RUN: every check passed, not paying"); process.exit(0); }

const buyerEvm = privateKeyToAccount(key("buyer")).address;
const buyerId = await accountIdOf(buyerEvm);
if (!buyerId) throw new Error(`fund the buyer first: ${buyerEvm}`);
const signer = createClientHederaSigner(buyerId, PrivateKey.fromStringECDSA(key("buyer").replace(/^0x/, "")), { network: "hedera:testnet" });
// The policy is enforced inside the payment path: the scheme signs nothing unless the requirement it is asked to pay
// is on hedera:testnet, pays the account the ENS name vouches for (when a name was used) and costs at most MAX_TINYBAR.
const inner = new ExactHederaScheme(signer);
const guarded = Object.create(inner);
guarded.createPaymentPayload = (version, req, ctx) => {
  if (req.network !== "hedera:testnet") throw new Error(`refusing to pay on ${req.network}`);
  if (vouched && req.payTo !== vouched) throw new Error(`refusing to pay ${req.payTo}: ${target} vouches for ${vouched}`);
  if (consented && !consented.has((payeeEvm ?? "").toLowerCase())) throw new Error(`refusing to pay ${req.payTo}: not an ENSIP-28 consented account of ${target}`);
  if (BigInt(req.amount) > MAX_TINYBAR) throw new Error(`refusing to pay ${req.amount} tinybar, more than ${MAX_TINYBAR}`);
  return inner.createPaymentPayload(version, req, ctx);
};
const client = new x402Client().register("hedera:testnet", guarded);
// The x402 client's own spend controls allow only HBAR (asset 0.0.0) on hedera:testnet, capped per payment as well.
client.setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: MAX_TINYBAR.toString() }] });
const pay = wrapFetchWithPayment(fetch, client);
const res = await pay(url);
const receipt = res.headers.get("payment-response");
console.log(`paid from ${buyerId}: HTTP ${res.status}${receipt ? `, settlement ${JSON.parse(Buffer.from(receipt, "base64").toString()).transaction ?? "recorded"}` : ""}`);
console.log(JSON.stringify(await res.json(), null, 2));
