#!/usr/bin/env node
// A separate buyer pays the agent 0.05 HBAR over x402 for its latest signal. The buyer has its own key and Hedera account
// (keys/buyer.key); the payment lands in the agent's account and shows on its track record.
//   node scripts/buy-signal.mjs [http://localhost:8787/signal]
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { key, accountIdOf } from "../src/config.mjs";

const url = process.argv[2] ?? "http://localhost:8787/signal";
const buyerEvm = privateKeyToAccount(key("buyer")).address;
const buyerId = await accountIdOf(buyerEvm);
if (!buyerId) throw new Error(`fund the buyer first: ${buyerEvm}`);
const signer = createClientHederaSigner(buyerId, PrivateKey.fromStringECDSA(key("buyer").replace(/^0x/, "")), { network: "hedera:testnet" });
const client = new x402Client().register("hedera:*", new ExactHederaScheme(signer));
const pay = wrapFetchWithPayment(fetch, client);

const first = await fetch(url);
console.log(`without paying: HTTP ${first.status}`);
const res = await pay(url);
const receipt = res.headers.get("payment-response");
console.log(`paid: HTTP ${res.status}${receipt ? `, settlement ${JSON.parse(Buffer.from(receipt, "base64").toString()).transaction ?? "recorded"}` : ""}`);
console.log(JSON.stringify(await res.json(), null, 2));
