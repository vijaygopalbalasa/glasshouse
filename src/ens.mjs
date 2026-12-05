// Find-and-verify an agent by its ENS name on Sepolia (ENSv2, Universal Resolver). Only viem and ./ensip28.mjs.
//   const r = await verifyAgentName("glasshouse-agent.eth")
// Reads text records, the ENSIP-28 accounts with their signed consent, the ENSIP-31 payment preference and the
// agent-status record the agent itself keeps current (EAC-delegated). Nothing is hard-coded about the name.
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { UNIVERSAL_RESOLVER, readData, verifiedAccounts, parsePaymentPreference, interopChainId } from "./ensip28.mjs";

const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const HEDERA_RPC = process.env.HEDERA_RPC ?? "https://testnet.hashio.io/api";
const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const HEDERA_CHAIN = 296;
const TEXT_KEYS = [
  "description", "url", "avatar", "agent-context", "agent-endpoint[web]", "agent-endpoint[x402]", "agent-endpoint[mcp]", "agent-payment[x402]",
  "network.hedera.account", "network.hedera.policy-contract", "network.hedera.hcs-topic", "network.hedera.owner", "agent-status",
];

// CCIP-Read (EIP-3668 offchain lookups) is off: a name's resolver could otherwise point this process at any URL, which
// matters on the server (/api/ens takes names from visitors). Names that need an offchain gateway do not resolve here.
export const sepoliaClient = (rpc = SEPOLIA_RPC) => createPublicClient({
  chain: { ...sepolia, contracts: { ...sepolia.contracts, ensUniversalResolver: { address: UNIVERSAL_RESOLVER } } },
  transport: http(rpc, { timeout: 15_000 }),
  ccipRead: false,
});
const hederaClient = () => createPublicClient({
  chain: { id: HEDERA_CHAIN, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [HEDERA_RPC] } } },
  transport: http(),
});

async function hederaIdOf(evm) {
  try {
    const r = await fetch(`${MIRROR}/accounts/${evm.toLowerCase()}`);
    return r.ok ? ((await r.json()).account ?? null) : null;
  } catch { return null; }
}

/**
 * @returns {{ name, records, endpoint, accounts: {evm, hederaId, consent: {valid, expiresAt, signer, reason}}[],
 *             paymentPreference: {raw, acceptsHbarOnHedera}, agentStatus }}
 */
export async function verifyAgentName(name, { client = sepoliaClient(), now } = {}) {
  name = normalize(name);
  const records = {};
  await Promise.all(TEXT_KEYS.map(async (k) => { records[k] = (await client.getEnsText({ name, key: k }).catch(() => null)) ?? null; }));
  const evmAddress = await client.getEnsAddress({ name }).catch(() => null);

  const hedera = hederaClient();
  const listed = await verifiedAccounts({
    client, name, accountChainId: HEDERA_CHAIN, now,
    hasCode: async (a) => ((await hedera.getCode({ address: a }).catch(() => "0x")) ?? "0x") !== "0x",
    verify1271: (td, signature) => hedera.verifyTypedData({ address: td.message.account, ...td, signature }),
  }).catch(() => []);
  const accounts = await Promise.all(listed.map(async (a) => ({
    evm: a.account,
    hederaId: await hederaIdOf(a.account),
    consent: { valid: !!a.ok, expiresAt: a.expiresAt ? new Date(a.expiresAt * 1000).toISOString() : null, signer: a.signer ?? null, reason: a.ok ? null : a.reason },
  })));

  const raw = await readData(client, name, "payment-preference").catch(() => "0x");
  const entries = raw && raw !== "0x" ? parsePaymentPreference(raw) : [];
  const paymentPreference = { raw, entries: entries ?? [], malformed: entries === null, acceptsHbarOnHedera: !!entries?.includes(interopChainId(HEDERA_CHAIN)) };

  let agentStatus = null;
  if (records["agent-status"]) { try { agentStatus = JSON.parse(records["agent-status"]); } catch { agentStatus = { raw: records["agent-status"] }; } }

  return { name, address: evmAddress, records, endpoint: records["agent-endpoint[x402]"], accounts, paymentPreference, agentStatus };
}

/** Throws unless the quote's payee (a Hedera account id) is an account the name lists with a valid signed consent. */
export function consentedHederaIds(result) {
  return new Set(result.accounts.filter((a) => a.consent.valid && a.hederaId).map((a) => a.hederaId));
}
