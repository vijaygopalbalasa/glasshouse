#!/usr/bin/env node
// The owner's side of a held trade. Lists trades the contract is holding for approval, and approves or rejects one.
//   node scripts/review.mjs                 list held trades
//   node scripts/review.mjs approve <id>    run it now (minOut is 97% of the pool quote at this moment)
//   node scripts/review.mjs reject <id>     drop it; its reserved budget is released
import { createWalletClient, createPublicClient, http, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, USDC, WHBAR, key, deployment, policyAbi } from "../src/config.mjs";

const [cmd, idArg] = process.argv.slice(2);
const d = deployment();
const abi = policyAbi();
const owner = privateKeyToAccount(key("owner"));
const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
const wallet = createWalletClient({ chain: hederaTestnet, transport: http(), account: owner });
const routerAbi = [{ type: "function", name: "getAmountsOut", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address[]" }], outputs: [{ type: "uint256[]" }] }];

const nextId = Number(await pub.readContract({ address: d.policy, abi, functionName: "nextId" }));
const held = [];
for (let id = Math.max(1, nextId - 50); id < nextId; id++) {
  const [kind, token, amountIn, , day, , open] = await pub.readContract({ address: d.policy, abi, functionName: "pending", args: [BigInt(id)] });
  if (open) held.push({ id, kind, token, amountIn, day });
}

if (!cmd) {
  if (!held.length) console.log("no trades are waiting for the owner");
  for (const h of held) console.log(`#${h.id}: buy USDC with ${Number(h.amountIn) / 1e8} HBAR (UTC day ${h.day}) is waiting for you`);
  process.exit(0);
}
if (!["approve", "reject"].includes(cmd) || !idArg) throw new Error("usage: review.mjs [approve|reject <id>]");
const h = held.find((x) => x.id === Number(idArg));
if (!h) throw new Error(`#${idArg} is not waiting for approval`);

let args = [BigInt(h.id)];
if (cmd === "approve") {
  const bal = await pub.getBalance({ address: d.policy });
  if (bal / 10n ** 10n < h.amountIn) throw new Error(`the contract holds ${Number(bal) / 1e18} HBAR, less than the ${Number(h.amountIn) / 1e8} HBAR this trade needs; fund it first`);
  const [, out] = await pub.readContract({ address: d.router, abi: routerAbi, functionName: "getAmountsOut", args: [h.amountIn, [WHBAR, USDC.evm]] });
  args.push((out * 97n) / 100n);
}
const [gas, gasPrice] = await Promise.all([pub.estimateContractGas({ address: d.policy, abi, functionName: cmd, args, account: owner.address }), pub.getGasPrice()]);
const tx = await wallet.writeContract({ address: d.policy, abi, functionName: cmd, args, gas: (gas * 115n) / 100n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n });
const rc = await pub.waitForTransactionReceipt({ hash: tx });
const ev = parseEventLogs({ abi, logs: rc.logs }).find((e) => e.eventName === "Approved" || e.eventName === "Rejected");
console.log(`#${h.id} ${cmd === "approve" ? "approved" : "rejected"}: ${rc.status}${ev?.eventName === "Approved" ? `, bought ${Number(ev.args.amountOut) / 10 ** USDC.decimals} USDC` : ""}; tx ${tx}`);
