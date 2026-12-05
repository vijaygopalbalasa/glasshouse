#!/usr/bin/env node
// Sends ONE real Sepolia transaction from the agent key (which holds ROLE_SET_TEXT for the "agent-status" record only) that
// tries to set the "url" record of glasshouse-agent.eth. A fixed gas limit skips estimation, so the transaction is mined and
// reverts on chain. The result and the url read-back are saved in deployments/ens-sepolia.json (eacRefusalTx).
//   node scripts/eac-refusal.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, toHex, decodeErrorResult } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { ROOT, key } from "../src/config.mjs";

const OUT = `${ROOT}deployments/ens-sepolia.json`;
const state = JSON.parse(readFileSync(OUT, "utf8"));
if (state.eacRefusalTx) throw new Error(`already sent: ${state.eacRefusalTx.hash}`);
const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const abi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
]);
const k = key("agent");
const agent = privateKeyToAccount(k.startsWith("0x") ? k : `0x${k}`);
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wallet = createWalletClient({ account: agent, chain: sepolia, transport: http(RPC) });
const getUrl = () => createPublicClient({ chain: sepolia, transport: http(RPC) }).getEnsText({ name: state.name, key: "url" });

const before = await getUrl();
const hash = await wallet.writeContract({ address: state.resolver, abi, functionName: "setText", args: [toHex(packetToBytes(state.name)), "url", "https://example.invalid"], gas: 200_000n });
console.log(`sent from ${agent.address}: ${hash}`);
const rc = await pub.waitForTransactionReceipt({ hash });
console.log(`status: ${rc.status}, block ${rc.blockNumber}, gas used ${rc.gasUsed}`);
if (rc.status === "success") { console.error("THE TRANSACTION SUCCEEDED: the role is not scoped. Stop."); process.exit(2); }

// Replay the same call at the block it was mined in to read the revert data.
let reason = null;
try {
  await pub.call({ account: agent, to: state.resolver, data: (await pub.getTransaction({ hash })).input, blockNumber: rc.blockNumber - 1n });
} catch (e) {
  const raw = e.walk?.((x) => typeof x?.data === "string" && x.data.startsWith("0x"))?.data;
  try { const d = decodeErrorResult({ abi, data: raw }); reason = `${d.errorName}(resource ${d.args[0]}, roleBitmap ${d.args[1]}, account ${d.args[2]})`; } catch { reason = raw ?? e.shortMessage; }
}
console.log(`revert reason: ${reason}`);
await new Promise((r) => setTimeout(r, 5000));
const after = await getUrl();
console.log(`url before: ${before}\nurl after:  ${after}\nunchanged: ${before === after}`);
state.eacRefusalTx = { hash, status: rc.status, block: rc.blockNumber.toString(), from: agent.address, tried: 'setText(glasshouse-agent.eth, "url", "https://example.invalid")', revertReason: reason, urlBefore: before, urlAfter: after, unchanged: before === after };
writeFileSync(OUT, JSON.stringify(state, null, 2) + "\n");
