#!/usr/bin/env node
// Finishes a deployment whose contract already exists: funds it with HBAR, creates the agent's HCS topic, writes out/deploy.json.
//   node scripts/finish-deploy.mjs <policyEvmAddress> <deployTx> [fundHbar]
import { writeFileSync, mkdirSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { Client, PrivateKey, AccountId, TopicCreateTransaction, TransferTransaction, Hbar } from "@hashgraph/sdk";
import { ROOT, MIRROR, ROUTER, WHBAR, USDC, HBAR, key, accountIdOf } from "../src/config.mjs";

const [policy, deployTx, fundArg] = process.argv.slice(2);
const fund = Math.round(Number(fundArg ?? "0.5") * 1e8);
const owner = privateKeyToAccount(key("owner")), agent = privateKeyToAccount(key("agent"));
const ownerId = await accountIdOf(owner.address), agentId = await accountIdOf(agent.address);
const contractId = (await (await fetch(`${MIRROR}/contracts/${policy}`)).json()).contract_id;
console.log(`policy ${policy} = ${contractId}; owner ${ownerId}; agent ${agentId}`);
const ownerClient = Client.forTestnet().setOperator(AccountId.fromString(ownerId), PrivateKey.fromStringECDSA(key("owner").replace(/^0x/, "")));
if (fund > 0) {
  const rx = await (await new TransferTransaction().addHbarTransfer(AccountId.fromString(ownerId), Hbar.fromTinybars(-fund)).addHbarTransfer(AccountId.fromString(contractId), Hbar.fromTinybars(fund)).execute(ownerClient)).getReceipt(ownerClient);
  console.log(`funded ${fund / 1e8} HBAR: ${rx.status}`);
}
ownerClient.close();
const agentKey = PrivateKey.fromStringECDSA(key("agent").replace(/^0x/, ""));
const client = Client.forTestnet().setOperator(AccountId.fromString(agentId), agentKey);
const topic = (await (await new TopicCreateTransaction().setTopicMemo("Glasshouse agent decision log").setSubmitKey(agentKey.publicKey).execute(client)).getReceipt(client)).topicId.toString();
client.close();
console.log(`HCS topic ${topic}`);
const LIMITS = { maxTrade: (1n * HBAR).toString(), dailyCap: (3n * HBAR).toString(), approvalAbove: (6n * HBAR / 10n).toString() };
const out = { network: "hedera:testnet", policy, policyId: contractId, deployTx, owner: { id: ownerId, evm: owner.address }, agent: { id: agentId, evm: agent.address },
  topic, router: ROUTER, whbar: WHBAR, usdc: USDC, limits: LIMITS, at: new Date().toISOString() };
mkdirSync(`${ROOT}out`, { recursive: true }); mkdirSync(`${ROOT}deployments`, { recursive: true });
writeFileSync(`${ROOT}out/deploy.json`, JSON.stringify(out, null, 2));
writeFileSync(`${ROOT}deployments/testnet.json`, JSON.stringify(out, null, 2));
console.log("written out/deploy.json and deployments/testnet.json");
