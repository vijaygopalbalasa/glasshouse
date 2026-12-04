#!/usr/bin/env node
// The owner sets the agent's limits on the GlassPolicy contract (owner key only; the contract rejects anyone else).
//   node scripts/set-limits.mjs <maxTradeHbar> <dailyCapHbar> <approvalAboveHbar>
//   node scripts/set-limits.mjs              prints the current limits
import { createWalletClient, createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, key, deployment, policyAbi } from "../src/config.mjs";

const d = deployment();
const abi = policyAbi();
const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
const hb = (t) => Number(t) / 1e8;
const show = async (label) => {
  const [maxTrade, dailyCap, approvalAbove] = await pub.readContract({ address: d.policy, abi, functionName: "limits" });
  console.log(`${label}: largest trade ${hb(maxTrade)} HBAR, per UTC day ${hb(dailyCap)} HBAR, owner approves above ${hb(approvalAbove)} HBAR`);
};

const args = process.argv.slice(2);
if (!args.length) { await show("current limits"); process.exit(0); }
if (args.length !== 3 || args.some((a) => !(Number(a) > 0))) throw new Error("usage: set-limits.mjs <maxTradeHbar> <dailyCapHbar> <approvalAboveHbar> (all positive numbers)");
const [maxTrade, dailyCap, approvalAbove] = args.map((a) => BigInt(Math.round(Number(a) * 1e8)));
// The contract enforces the same: maxTrade <= dailyCap and approvalAbove <= maxTrade.
if (maxTrade > dailyCap || approvalAbove > maxTrade) throw new Error("need largest trade <= daily budget and approval threshold <= largest trade");

await show("before");
const owner = privateKeyToAccount(key("owner"));
const wallet = createWalletClient({ chain: hederaTestnet, transport: http(), account: owner });
const args3 = [{ maxTrade, dailyCap, approvalAbove }];
const [gas, gasPrice] = await Promise.all([pub.estimateContractGas({ address: d.policy, abi, functionName: "setLimits", args: args3, account: owner.address }), pub.getGasPrice()]);
const tx = await wallet.writeContract({ address: d.policy, abi, functionName: "setLimits", args: args3, gas: (gas * 115n) / 100n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n });
const rc = await pub.waitForTransactionReceipt({ hash: tx });
console.log(`setLimits by the owner: ${rc.status}; tx ${tx}`);
await show("after");
