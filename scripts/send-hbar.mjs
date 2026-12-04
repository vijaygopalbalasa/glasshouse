#!/usr/bin/env node
// Moves HBAR between this build's own accounts with the native SDK (cheap; an EVM value transfer costs far more gas).
// The sender pays the fee itself, which also completes a hollow (alias-only) account so it can sign x402 payments.
//   node scripts/send-hbar.mjs <fromKeyName> <toAccountId|0xEvmAddress> <hbar>
import { privateKeyToAccount } from "viem/accounts";
import { Client, PrivateKey, AccountId, TransferTransaction, Hbar } from "@hashgraph/sdk";
import { key, accountIdOf } from "../src/config.mjs";

const [from, to, amount] = process.argv.slice(2);
if (!from || !to || !amount) throw new Error("usage: send-hbar.mjs <owner|agent|buyer> <0.0.x|0xEvmAddress> <hbar>");
const fromId = await accountIdOf(privateKeyToAccount(key(from)).address);
// A 0x EVM address as the target creates (or tops up) the alias account for that key: hollow until it first pays a fee.
const toId = /^0x[0-9a-fA-F]{40}$/.test(to) ? AccountId.fromEvmAddress(0, 0, to) : AccountId.fromString(to);
const tiny = Math.round(Number(amount) * 1e8);
const client = Client.forTestnet().setOperator(AccountId.fromString(fromId), PrivateKey.fromStringECDSA(key(from).replace(/^0x/, "")));
const rx = await (await new TransferTransaction().addHbarTransfer(AccountId.fromString(fromId), Hbar.fromTinybars(-tiny)).addHbarTransfer(toId, Hbar.fromTinybars(tiny)).execute(client)).getReceipt(client);
client.close();
console.log(`${amount} HBAR ${from} ${fromId} -> ${to}: ${rx.status}`);
