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

let url = target, vouched = null;
if (target.endsWith(".eth")) {
  url = await ens.getEnsText({ name: target, key: "agent-endpoint[x402]" });
  vouched = await ens.getEnsText({ name: target, key: "network.hedera.account" });
  if (!url || !vouched) throw new Error(`${target} has no agent-endpoint[x402] or network.hedera.account record`);
  console.log(`${target} -> endpoint ${url}, pays Hedera account ${vouched}`);
}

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
const pay = wrapFetchWithPayment(fetch, new x402Client().register("hedera:*", new ExactHederaScheme(signer)));
const res = await pay(url);
const receipt = res.headers.get("payment-response");
console.log(`paid from ${buyerId}: HTTP ${res.status}${receipt ? `, settlement ${JSON.parse(Buffer.from(receipt, "base64").toString()).transaction ?? "recorded"}` : ""}`);
console.log(JSON.stringify(await res.json(), null, 2));
