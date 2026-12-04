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
import { key, accountIdOf } from "../src/config.mjs";

const target = process.argv[2] ?? "glasshouse-agent.eth";
const ens = createPublicClient({
  chain: { ...sepolia, contracts: { ...sepolia.contracts, ensUniversalResolver: { address: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" } } },
  transport: http(process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com"),
});

const MAX_TINYBAR = 5_000_000n; // never pay more than 0.05 HBAR for a signal

let url = target, vouched = null;
if (target.endsWith(".eth")) {
  url = await ens.getEnsText({ name: target, key: "agent-endpoint[x402]" });
  vouched = await ens.getEnsText({ name: target, key: "network.hedera.account" });
  if (!url || !vouched) throw new Error(`${target} has no agent-endpoint[x402] or network.hedera.account record`);
  console.log(`${target} -> endpoint ${url}, pays Hedera account ${vouched}`);
}

if (!/^https:\/\//.test(url) && !/^http:\/\/localhost[:/]/.test(url)) throw new Error(`refusing a non-https endpoint: ${url}`);
const first = await fetch(url);
console.log(`without paying: HTTP ${first.status}`);
const quote = JSON.parse(Buffer.from(first.headers.get("payment-required") ?? "", "base64").toString() || "{}");
const payTo = quote.accepts?.[0]?.payTo;
console.log(`quote: ${Number(quote.accepts?.[0]?.amount ?? 0) / 1e8} HBAR to ${payTo} on ${quote.accepts?.[0]?.network}`);
if (vouched && payTo !== vouched) throw new Error(`refusing to pay: the quote pays ${payTo}, but ${target} vouches for ${vouched}`);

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
