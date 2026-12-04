// ENS upgrades for glasshouse-agent.eth on Sepolia (ENSv2). Each step writes, then reads back with a fresh client.
//
//   node scripts/ens-upgrades.mjs consent    ENSIP-28: list the agent account and store its signed consent
//   node scripts/ens-upgrades.mjs delegate   EAC: the agent may set only the "agent-status" text record
//   node scripts/ens-upgrades.mjs registry   ENSIP-25: register in the ERC-8004 IdentityRegistry, link it from the name
//   node scripts/ens-upgrades.mjs            all three, in that order
//
// Keys come from keys/owner.key and keys/agent.key, in process only, never printed. Sepolia only.
import { readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, toHex, keccak256, stringToHex, parseEventLogs,
  formatEther, parseEther, getAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { ROOT, key, MIRROR } from "../src/config.mjs";
import { agentContext } from "../src/agent-context.mjs";
import {
  signConsent, encodeProof, encodeAccounts, accountsKey, proofKey, verifiedAccounts, readData, interopAddress, SEPOLIA, TWO_YEARS,
} from "../src/ensip28.mjs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const OUT = `${ROOT}deployments/ens-sepolia.json`;
const SITE = "https://glasshouse-six-peach.vercel.app";
const HEDERA = 296;
const ROLE_SET_TEXT = 1n << 4n;
const REGISTRY_8004 = "0x8004A818BFB912233c491871b3d84c89A494BD9e"; // ERC-8004 IdentityRegistry on Sepolia, erc-8004/erc-8004-contracts README

const resolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
  "function grantSetterRoles(bytes setter, address account)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
]);
const registryAbi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

const read = () => JSON.parse(readFileSync(OUT, "utf8"));
const save = (s) => writeFileSync(OUT, JSON.stringify(s, null, 2) + "\n");
const dns = (n) => toHex(packetToBytes(n));
const acct = (n) => { const k = key(n); return privateKeyToAccount(k.startsWith("0x") ? k : `0x${k}`); };
const fresh = () => createPublicClient({ chain: sepolia, transport: http(RPC) });
const pub = fresh();
const wallet = (account) => createWalletClient({ account, chain: sepolia, transport: http(RPC) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(label, account, req) {
  const hash = await wallet(account).writeContract({ chain: sepolia, ...req });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  console.log(`${label}: ${hash}`);
  return { hash, rc };
}
// A read right after a write can hit a node that is a block behind; poll until the check passes.
async function until(label, fn, tries = 8) {
  for (let i = 0; i < tries; i++) { const r = await fn(); if (r) return r; await sleep(3000); }
  throw new Error(`read-back failed: ${label}`);
}

// ---- ENSIP-28 -------------------------------------------------------------------------------------------------
async function consent(state) {
  const owner = acct("owner"), agent = acct("agent");
  const name = state.name;
  const expiresAt = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  // The AGENT signs; the owner (who holds the name) writes the records.
  const signature = await signConsent(agent, { name, ensChainId: SEPOLIA, accountChainId: HEDERA, expiresAt });
  const dn = dns(name);
  const calls = [
    encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dn, accountsKey(HEDERA), encodeAccounts([agent.address])] }),
    encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dn, proofKey(HEDERA, agent.address), encodeProof(expiresAt, signature)] }),
  ];
  const { hash } = await send("ENSIP-28 records", owner, { address: state.resolver, abi: resolverAbi, functionName: "multicall", args: [calls] });

  // Fresh client, nothing shared with the write path. The agent address is an EOA alias on Hedera, so ecrecover applies.
  const accounts = await until("ensip28", async () => {
    const r = await verifiedAccounts({ client: fresh(), name, accountChainId: HEDERA });
    return r.length && r.every((a) => a.ok) ? r : null;
  });
  for (const a of accounts) console.log(`  ${name} lists ${a.account} on chain ${HEDERA}: consent verified (${a.method}), expires ${new Date(a.expiresAt * 1000).toISOString()}`);
  if (getAddress(accounts[0].account) !== getAddress(agent.address)) throw new Error("listed account is not the agent");
  state.ensip28 = { key: accountsKey(HEDERA), proofKey: proofKey(HEDERA, agent.address), account: agent.address, expiresAt, expiresAtIso: new Date(expiresAt * 1000).toISOString(), tx: hash, verified: true };
  save(state);
}

// ---- EAC: the agent may set one text record -------------------------------------------------------------------
async function latestDecision() {
  const r = await fetch(`${MIRROR}/topics/${read().topic ?? "0.0.11718025"}/messages?order=desc&limit=12`);
  const msgs = (await r.json()).messages ?? [];
  const groups = new Map();
  for (const m of msgs) {
    const id = m.chunk_info ? JSON.stringify(m.chunk_info.initial_transaction_id) : String(m.sequence_number);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(m);
  }
  for (const g of [...groups.values()].sort((a, b) => b[0].sequence_number - a[0].sequence_number)) {
    g.sort((a, b) => a.sequence_number - b.sequence_number);
    if (g.length !== (g[0].chunk_info?.total ?? 1)) continue;
    try {
      const j = JSON.parse(g.map((m) => Buffer.from(m.message, "base64").toString()).join(""));
      const decided = typeof j.decided === "string" ? j.decided : (j.decided?.action ?? j.decided?.summary ?? JSON.stringify(j.decided));
      return { lastDecision: `${decided} (${j.chain?.verdict ?? "no verdict"})`, hcsSeq: g.at(-1).sequence_number, at: new Date(Number(g.at(-1).consensus_timestamp.split(".")[0]) * 1000).toISOString() };
    } catch { /* keep looking */ }
  }
  throw new Error("no complete decision message on the HCS topic");
}

async function delegate(state) {
  const owner = acct("owner"), agent = acct("agent");
  const name = state.name, dn = dns(name);
  const textResource = keccak256(stringToHex("agent-status"));

  // Gas for the agent: at most 0.005 Sepolia ETH from the owner, only if it has less than 0.002.
  if ((await pub.getBalance({ address: agent.address })) < parseEther("0.002")) {
    const hash = await wallet(owner).sendTransaction({ chain: sepolia, to: agent.address, value: parseEther("0.005") });
    await pub.waitForTransactionReceipt({ hash });
    console.log(`fund agent gas (0.005 Sepolia ETH): ${hash}`);
    state.eac = { ...(state.eac ?? {}), fundTx: hash };
  }

  // Grant ROLE_SET_TEXT scoped to the single text key (the setter's calldata names the key; name and value are ignored).
  const setter = encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x", "agent-status", ""] });
  const granted = (c) => c.readContract({ address: state.resolver, abi: resolverAbi, functionName: "hasRoles", args: [BigInt(textResource), ROLE_SET_TEXT, agent.address] });
  if (!(await granted(pub))) {
    const { hash } = await send("grant agent ROLE_SET_TEXT on key agent-status only", owner, { address: state.resolver, abi: resolverAbi, functionName: "grantSetterRoles", args: [setter, agent.address] });
    state.eac = { ...(state.eac ?? {}), grantTx: hash };
  }
  await until("role grant", async () => (await granted(fresh())) || null);
  const rootText = await fresh().readContract({ address: state.resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [ROLE_SET_TEXT, agent.address] });
  if (rootText) throw new Error("agent holds a root-wide text role; refusing to continue");
  console.log("  agent holds ROLE_SET_TEXT on resource keccak256('agent-status') and no root-wide role");

  // Use it, from the agent key: set agent-status from the latest real HCS decision.
  const status = await latestDecision();
  const value = JSON.stringify(status);
  const { hash } = await send("agent sets agent-status", agent, { address: state.resolver, abi: resolverAbi, functionName: "setText", args: [dn, "agent-status", value] });
  const got = await until("agent-status", async () => { const v = await fresh().getEnsText({ name, key: "agent-status" }); return v === value ? v : null; });
  console.log(`  ${name} agent-status = ${got}`);

  // And the same key is refused everywhere else (simulated: the call reverts before any gas is spent).
  const refused = {};
  const attempts = [
    ["setText url", "setText", [dn, "url", "https://evil.example"]],
    ["setText description", "setText", [dn, "description", "hijacked"]],
    ["setText agent-context", "setText", [dn, "agent-context", "hijacked"]],
    ["setAddress 60", "setAddress", [dn, 60n, agent.address]],
    ["setData accounts[296]", "setData", [dn, accountsKey(HEDERA), "0x"]],
  ];
  for (const [label, fn, args] of attempts) {
    try {
      await pub.simulateContract({ account: agent, address: state.resolver, abi: resolverAbi, functionName: fn, args });
      throw new Error(`agent was ALLOWED to ${label}`);
    } catch (e) {
      if (String(e.message).startsWith("agent was ALLOWED")) throw e;
      const named = e.walk?.((x) => x?.data?.errorName)?.data?.errorName;
      refused[label] = named ? `${named} (the agent lacks the role for this record)` : "reverted";
      console.log(`  agent REFUSED: ${label} -> ${refused[label]}`);
    }
  }
  state.eac = { ...(state.eac ?? {}), role: "ROLE_SET_TEXT (1<<4)", resource: textResource, record: "agent-status", agent: agent.address, setStatusTx: hash, status, refusedWhenAgentTried: refused, verified: true };
  save(state);
}

// ---- ENSIP-25 -------------------------------------------------------------------------------------------------
async function registry(state) {
  const owner = acct("owner");
  const name = state.name;
  let agentId = state.ensip25?.agentId ? BigInt(state.ensip25.agentId) : null;
  let registerTx = state.ensip25?.registerTx;
  if (agentId === null) {
    const { hash, rc } = await send("ERC-8004 register agent", owner, { address: REGISTRY_8004, abi: registryAbi, functionName: "register", args: [SITE] });
    const [log] = parseEventLogs({ abi: registryAbi, eventName: "Registered", logs: rc.logs });
    agentId = log.args.agentId;
    registerTx = hash;
  }
  const key25 = `agent-registration[${interopAddress(SEPOLIA, REGISTRY_8004)}][${agentId}]`;
  const { hash } = await send("ENSIP-25 agent-registration record", owner, { address: state.resolver, abi: resolverAbi, functionName: "setText", args: [dns(name), key25, "1"] });

  // Verify both ways with a fresh client: the registry entry exists, and the name attests to it.
  const c = fresh();
  const [regOwner, uri] = await until("registry", async () => {
    try { return [await c.readContract({ address: REGISTRY_8004, abi: registryAbi, functionName: "ownerOf", args: [agentId] }), await c.readContract({ address: REGISTRY_8004, abi: registryAbi, functionName: "tokenURI", args: [agentId] })]; } catch { return null; }
  });
  const attested = await until("ensip25 text", async () => (await fresh().getEnsText({ name, key: key25 })) || null);
  console.log(`  registry ${REGISTRY_8004} agent ${agentId}: owner ${regOwner}, agentURI ${uri}`);
  console.log(`  ${name} text ${key25} = ${attested}`);
  state.ensip25 = { registry: REGISTRY_8004, registryErc7930: interopAddress(SEPOLIA, REGISTRY_8004), agentId: agentId.toString(), agentURI: uri, textKey: key25, registerTx, recordTx: hash, verified: attested !== "" };
  save(state);
}

// Point the ERC-8004 entry at the live registration file, and refresh agent-context so it references everything.
async function link(state) {
  const owner = acct("owner");
  const uri = `${SITE}/agent.json`;
  const id = BigInt(state.ensip25.agentId);
  const { hash: uriTx } = await send("ERC-8004 setAgentURI", owner, { address: REGISTRY_8004, abi: parseAbi(["function setAgentURI(uint256 agentId, string newURI)"]), functionName: "setAgentURI", args: [id, uri] });
  const got = await until("tokenURI", async () => (await fresh().readContract({ address: REGISTRY_8004, abi: registryAbi, functionName: "tokenURI", args: [id] })) === uri || null);
  console.log(`  tokenURI(${id}) = ${uri}`);
  const d = JSON.parse(readFileSync(`${ROOT}deployments/testnet.json`, "utf8"));
  const ctx = agentContext(d, SITE, state.ensip25);
  const { hash: ctxTx } = await send("agent-context", owner, { address: state.resolver, abi: resolverAbi, functionName: "setText", args: [dns(state.name), "agent-context", ctx] });
  await until("agent-context", async () => (await fresh().getEnsText({ name: state.name, key: "agent-context" })) === ctx || null);
  console.log(`  agent-context now ${ctx.split("\n").length} lines:\n${ctx}`);
  state.ensip25 = { ...state.ensip25, agentURI: uri, setAgentUriTx: uriTx };
  state.agentContextTx = ctxTx;
  save(state);
}

const steps = { consent, delegate, registry, link };
const want = process.argv[2] ? [process.argv[2]] : ["consent", "delegate", "registry", "link"];
for (const w of want) {
  if (!steps[w]) { console.error(`unknown step ${w}`); process.exit(1); }
  console.log(`\n== ${w}`);
  await steps[w](read()).catch((e) => { console.error(`${w} failed: ${e.shortMessage ?? e.message}`); process.exit(1); });
}
