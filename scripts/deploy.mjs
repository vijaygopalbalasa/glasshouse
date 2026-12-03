#!/usr/bin/env node
// Deploys GlassPolicy on Hedera testnet with the owner key, allows and associates USDC, funds it with HBAR, and creates the
// agent's HCS topic (only the agent key can write to it). Writes out/deploy.json. Run: node scripts/deploy.mjs [fundHbar]
import { createWalletClient, createPublicClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { Client, PrivateKey, AccountId, TopicCreateTransaction, TransferTransaction, Hbar, ContractId } from "@hashgraph/sdk";
import { ROOT, hederaTestnet, ROUTER, WHBAR, USDC, HBAR, WEIBAR, key, accountIdOf } from "../src/config.mjs";

const LIMITS = { maxTrade: 1n * HBAR, dailyCap: 3n * HBAR, approvalAbove: 6n * HBAR / 10n };
const fund = BigInt(Math.round(Number(process.argv[2] ?? "2") * 1e8));

const owner = privateKeyToAccount(key("owner"));
const agent = privateKeyToAccount(key("agent"));
const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
const wallet = createWalletClient({ chain: hederaTestnet, transport: http(), account: owner });
const art = JSON.parse(readFileSync(`${ROOT}contracts/out/GlassPolicy.sol/GlassPolicy.json`, "utf8"));
const abi = art.abi;

const ownerId = await accountIdOf(owner.address);
if (!ownerId) throw new Error(`fund the owner first: ${owner.address} (portal.hedera.com/faucet)`);
// The agent pays its own gas and HCS fees: the owner sends it a little HBAR, which also creates its Hedera account.
// Native transfers (cents of a cent) instead of EVM value transfers: Hedera charges most of an EVM call's gas limit.
const ownerClient = Client.forTestnet().setOperator(AccountId.fromString(ownerId), PrivateKey.fromStringECDSA(key("owner").replace(/^0x/, "")));
const sendHbar = async (to, tinybar) => {
  const rx = await (await new TransferTransaction().addHbarTransfer(AccountId.fromString(ownerId), Hbar.fromTinybars(-tinybar)).addHbarTransfer(to, Hbar.fromTinybars(tinybar)).execute(ownerClient)).getReceipt(ownerClient);
  return rx.status.toString();
};
let agentId = await accountIdOf(agent.address);
if (!agentId) {
  const h = await sendHbar(AccountId.fromEvmAddress(0, 0, agent.address), Number(1n * HBAR));
  for (let i = 0; i < 20 && !agentId; i++) { await new Promise((r) => setTimeout(r, 3000)); agentId = await accountIdOf(agent.address); }
  if (!agentId) throw new Error("agent account not visible on the mirror node yet; rerun");
  console.log(`sent the agent 2 HBAR for gas: ${h}`);
}
console.log(`owner ${ownerId} (${owner.address}), agent ${agentId} (${agent.address})`);

const { encodeDeployData } = await import("viem");
const data = encodeDeployData({ abi, bytecode: art.bytecode.object, args: [agent.address, ROUTER, WHBAR, LIMITS] });
const est = await pub.estimateGas({ account: owner.address, data });
console.log(`deploy gas estimate ${est}`);
const gasPrice = await pub.getGasPrice();
const fee = { maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n };
const hash = await wallet.deployContract({ abi, bytecode: art.bytecode.object, args: [agent.address, ROUTER, WHBAR, LIMITS], gas: (est * 105n) / 100n, ...fee });
const rc = await pub.waitForTransactionReceipt({ hash });
const policy = rc.contractAddress;
console.log(`GlassPolicy ${policy} (tx ${hash})`);

const send = async (functionName, args = [], value = 0n) => {
  const g = await pub.estimateContractGas({ address: policy, abi, functionName, args, value, account: owner.address });
  const h = await wallet.writeContract({ address: policy, abi, functionName, args, value, gas: (g * 12n) / 10n, ...fee });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  console.log(`${functionName}: ${r.status} ${h}`);
  return h;
};
await send("allowToken", [USDC.evm, true]);
await send("associate", [USDC.evm]);
const policyId = (await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/${policy}`)).json()).contract_id;
const fh = await sendHbar(AccountId.fromString(policyId), Number(fund));
console.log(`funded ${Number(fund) / 1e8} HBAR: ${fh}`);

// HCS topic for the agent's decision log; only the agent's key may submit.
const agentKey = PrivateKey.fromStringECDSA(key("agent").replace(/^0x/, ""));
const client = Client.forTestnet().setOperator(AccountId.fromString(agentId), agentKey);
const topicRx = await (await new TopicCreateTransaction().setTopicMemo("Glasshouse agent decision log").setSubmitKey(agentKey.publicKey).execute(client)).getReceipt(client);
const topic = topicRx.topicId.toString();
console.log(`HCS topic ${topic}`);
client.close();
ownerClient.close();

mkdirSync(`${ROOT}out`, { recursive: true });
const out = { network: "hedera:testnet", policy, deployTx: hash, owner: { id: ownerId, evm: owner.address }, agent: { id: agentId, evm: agent.address },
  topic, router: ROUTER, whbar: WHBAR, usdc: USDC, limits: Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, v.toString()])), at: new Date().toISOString() };
writeFileSync(`${ROOT}out/deploy.json`, JSON.stringify(out, null, 2));
writeFileSync(`${ROOT}deployments/testnet.json`, JSON.stringify(out, null, 2));
console.log("written out/deploy.json and deployments/testnet.json");
