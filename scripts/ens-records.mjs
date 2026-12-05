#!/usr/bin/env node
// Prints what an agent's ENS name publishes, read live from Sepolia (ENSv2, Universal Resolver, CCIP-Read off), for the
// name and its fleet: endpoints (ENSIP-26), the ERC-8004 registry link (ENSIP-25) checked against the registry itself,
// the Hedera account with its signed consent (ENSIP-28), the payment preference (ENSIP-31) and the agent's own status.
// Read-only: it signs nothing and sends nothing.
//   node scripts/ens-records.mjs [name]      default glasshouse-agent.eth
import { parseAbi } from "viem";
import { verifyAgentName, sepoliaClient } from "../src/ens.mjs";
import { interopAddress, SEPOLIA } from "../src/ensip28.mjs";

const REGISTRY_8004 = "0x8004A818BFB912233c491871b3d84c89A494BD9e"; // ERC-8004 IdentityRegistry on Sepolia
const AGENT_ID = 11601n;
const name = process.argv[2] ?? "glasshouse-agent.eth";
const client = sepoliaClient();
const cut = (s, n) => (s && s.length > n ? `${s.slice(0, n - 3)}...` : s);
const row = (label, value) => console.log(`  ${label.padEnd(28)} ${value}`);

const r = await verifyAgentName(name, { client });
console.log(`${name}: its records, read live from Sepolia ENSv2`);
for (const k of ["agent-endpoint[x402]", "agent-endpoint[web]", "agent-endpoint[mcp]"]) if (r.records[k]) row(k, r.records[k]);

const key25 = `agent-registration[${interopAddress(SEPOLIA, REGISTRY_8004)}][${AGENT_ID}]`;
const reg = parseAbi(["function ownerOf(uint256) view returns (address)", "function tokenURI(uint256) view returns (string)"]);
const [linked, owner, uri] = await Promise.all([
  client.getEnsText({ name, key: key25 }).catch(() => null),
  client.readContract({ address: REGISTRY_8004, abi: reg, functionName: "ownerOf", args: [AGENT_ID] }).catch(() => null),
  client.readContract({ address: REGISTRY_8004, abi: reg, functionName: "tokenURI", args: [AGENT_ID] }).catch(() => null),
]);
row("agent-registration", `ERC-8004 agent ${AGENT_ID} ${linked ? "is linked from the name" : "is NOT linked"} (ENSIP-25)`);
row("", `registry check: owner ${cut(owner, 12)}, file ${String(uri).replace(/^https:\/\//, "")}`);
for (const a of r.accounts) row("accounts[296]", `${a.hederaId}, ${a.consent.valid ? "signed its own consent (ENSIP-28)" : `consent INVALID: ${a.consent.reason}`}`);
row("payment-preference", r.paymentPreference.acceptsHbarOnHedera ? "native HBAR on Hedera testnet (ENSIP-31)" : "does not list HBAR on Hedera");
if (r.agentStatus) row("agent-status", cut(`${r.agentStatus.lastDecision ?? JSON.stringify(r.agentStatus)}, HCS #${r.agentStatus.hcsSeq ?? "?"}`, 70));

console.log(`its fleet, as subnames:`);
for (const sub of ["trader", "scout"]) {
  const s = await verifyAgentName(`${sub}.${name}`, { client });
  const a = s.accounts[0];
  row(`${sub}.${name}`, a ? `${a.hederaId}, ${a.consent.valid ? "consent signed" : "consent INVALID"}` : "no Hedera account listed");
}
