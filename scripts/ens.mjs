// Gives the Glasshouse agent an ENSv2 name on Sepolia, then reads it back through the Universal Resolver.
//
//   node scripts/ens.mjs            register (or resume) and verify
//   node scripts/ens.mjs --verify   only the fresh read
//
// Flow: deploy the owner's PermissionedResolver proxy through the VerifiableFactory, mint test USDC (the ENSv2 registrar
// charges in ERC20), commit, wait the minimum commitment age, register the .eth name with that resolver, then write the
// agent records in one resolver multicall. "trader.<name>.eth" is served by the same resolver as its own record bundle
// (subnames as resolver records, no subname token needed). The owner key is read from keys/owner.key and never printed.
// Contract addresses are the Sepolia ENSv2 set that docs.ens.domains pins (contracts-v2 commit 07e55a05, 2026-10-01).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createPublicClient, createWalletClient, http, parseAbi, keccak256, stringToHex, toHex, encodeAbiParameters,
  encodeFunctionData, decodeFunctionResult, namehash, getAddress, concatHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { ROOT, key } from "../src/config.mjs";
import { agentContext } from "../src/agent-context.mjs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const OUT = `${ROOT}deployments/ens-sepolia.json`;
const SITE = "https://glasshouse-six-peach.vercel.app";
const CANDIDATES = ["glasshouse-agent", "glasshouseagent", "glasshouse-trader"];
const DURATION = 31_536_000n; // 1 year
const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n; // every role and its admin (docs)
const HEDERA_COIN = 0x80000000n + 296n; // ENSIP-11 coin type for EVM chain 296
const ZERO = "0x0000000000000000000000000000000000000000";

const ENS = {
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", // upgradable proxy, same address on every network
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  mockUSDC: "0x240b0316df57887dbbe58b586508b19e633a14aa",
};

const registrarAbi = parseAbi([
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) view returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function commitmentAt(bytes32 commitment) view returns (uint64)",
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
]);
const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
]);
const resolverAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function multicall(bytes[] calls) returns (bytes[])",
]);
const usdcAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const urAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);

const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const dns = (name) => toHex(packetToBytes(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = () => (existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {});
const save = (s) => writeFileSync(OUT, JSON.stringify(s, null, 2) + "\n");

// ERC-7930 interoperable address, version 1, CAIP-2 eip155 chain type; a zero-length address means the chain's native asset.
function interopChainId(chainId) {
  const ref = BigInt(chainId).toString(16);
  const refHex = (ref.length % 2 ? "0" : "") + ref;
  return `0x0001${"0000"}${(refHex.length / 2).toString(16).padStart(2, "0")}${refHex}00`;
}

function records(name, d, reg, fleet) {
  const hedera = 296; // Hedera testnet EVM chain id
  const context = agentContext(d, SITE, reg, fleet);
  const payment = JSON.stringify({ protocol: "x402", network: d.network, asset: "HBAR", amount: "0.05", payTo: d.agent.id, resource: `${SITE}/signal` });
  const text = {
    description: "AI trading agent on Hedera with a public track record: limits enforced by contract, every decision on HCS",
    url: SITE,
    "agent-context": context,
    "agent-endpoint[web]": SITE,
    "agent-endpoint[x402]": `${SITE}/signal`,
    "agent-endpoint[mcp]": `${SITE}/mcp`,
    "agent-payment[x402]": payment,
    "network.hedera.account": d.agent.id,
    "network.hedera.policy-contract": d.policyId,
    "network.hedera.hcs-topic": d.topic,
    "network.hedera.owner": d.owner.id,
  };
  return { name, text };
}

async function main() {
  const verifyOnly = process.argv.includes("--verify");
  const d = JSON.parse(readFileSync(`${ROOT}deployments/testnet.json`, "utf8"));
  const state = load();
  if (verifyOnly) return verify(state, d);

  const k = key("owner");
  const account = privateKeyToAccount(k.startsWith("0x") ? k : `0x${k}`);
  if (getAddress(account.address) !== getAddress(d.owner.evm)) throw new Error("keys/owner.key does not match the owner in testnet.json");
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC) });
  const send = async (label, req) => {
    const hash = await wallet.writeContract(req);
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${label} reverted: ${hash}`);
    console.log(`${label}: ${hash}`);
    return { hash, rc };
  };
  state.chain = "sepolia";
  state.contracts = ENS;
  state.owner = account.address;
  state.tx ??= {};

  // 1. pick a name
  let label = state.label;
  if (!label) {
    for (const c of CANDIDATES) {
      if (await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "isAvailable", args: [c] })) { label = c; break; }
      console.log(`${c}.eth is taken`);
    }
    if (!label) throw new Error("none of the candidate names is available");
    state.label = label;
  }
  const name = normalize(`${label}.eth`);
  const subName = `trader.${name}`;
  state.name = name;
  state.subname = subName;
  console.log(`name: ${name}`);

  // 2. the owner's resolver proxy (salt scheme from the docs, so the address is predictable)
  const salt = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }],
    [keccak256(stringToHex("OwnedResolver")), account.address, 0n])));
  const predicted = await pub.readContract({ address: ENS.verifiableFactory, abi: factoryAbi, functionName: "predictProxyAddress", args: [account.address, salt] });
  let resolver = state.resolver;
  if (!resolver) {
    const code = await pub.getCode({ address: predicted });
    if (code && code !== "0x") resolver = predicted;
    else {
      const init = encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [[{ account: account.address, roleBitmap: ALL_ROLES }], []] });
      const { hash } = await send("deploy resolver proxy", { address: ENS.verifiableFactory, abi: factoryAbi, functionName: "deployProxy", args: [ENS.permissionedResolverImpl, salt, init] });
      resolver = predicted; // CREATE2 address from predictProxyAddress; confirmed by code below
      const code2 = await pub.getCode({ address: resolver });
      if (!code2 || code2 === "0x") throw new Error("resolver proxy not found at the predicted address");
      state.tx.deployResolver = hash;
    }
    state.resolver = resolver;
    save(state);
  }
  console.log(`resolver: ${resolver}`);

  // 3. register: price, test USDC, commit, wait, register
  const registered = !(await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "isAvailable", args: [label] }));
  if (!registered) {
    const [base, premium] = await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "getRegisterPrice", args: [label, DURATION, ENS.mockUSDC] });
    const price = base + premium;
    state.priceUsdc = (Number(price) / 1e6).toFixed(6);
    const bal = await pub.readContract({ address: ENS.mockUSDC, abi: usdcAbi, functionName: "balanceOf", args: [account.address] });
    if (bal < price) { const { hash } = await send("mint test USDC", { address: ENS.mockUSDC, abi: usdcAbi, functionName: "mint", args: [account.address, price * 2n] }); state.tx.mintUsdc = hash; }
    const allowance = await pub.readContract({ address: ENS.mockUSDC, abi: usdcAbi, functionName: "allowance", args: [account.address, ENS.ethRegistrar] });
    if (allowance < price) { const { hash } = await send("approve USDC", { address: ENS.mockUSDC, abi: usdcAbi, functionName: "approve", args: [ENS.ethRegistrar, price] }); state.tx.approveUsdc = hash; }

    state.pending ??= { secret: toHex(randomBytes(32)) };
    save(state);
    const referrer = `0x${"00".repeat(32)}`;
    const args = [label, account.address, state.pending.secret, ZERO, resolver, DURATION, referrer];
    const commitment = await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "makeCommitment", args });
    let at = await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "commitmentAt", args: [commitment] });
    if (at === 0n) {
      const { hash, rc } = await send("commit", { address: ENS.ethRegistrar, abi: registrarAbi, functionName: "commit", args: [commitment] });
      state.tx.commit = hash;
      at = (await pub.getBlock({ blockNumber: rc.blockNumber })).timestamp;
      save(state);
    }
    const minAge = await pub.readContract({ address: ENS.ethRegistrar, abi: registrarAbi, functionName: "MIN_COMMITMENT_AGE" });
    for (;;) {
      const now = (await pub.getBlock()).timestamp;
      if (now >= at + minAge + 2n) break;
      console.log(`waiting for commitment age (${at + minAge - now}s)...`);
      await sleep(10_000);
    }
    const { hash } = await send("register", { address: ENS.ethRegistrar, abi: registrarAbi, functionName: "register", args: [label, account.address, state.pending.secret, ZERO, resolver, DURATION, ENS.mockUSDC, referrer] });
    state.tx.register = hash;
    delete state.pending;
    save(state);
  } else console.log("already registered");

  // 4. records, one multicall: the agent name and the trader subname
  const agentAddr = getAddress(d.agent.evm);
  const call = (fn, args) => encodeFunctionData({ abi: resolverAbi, functionName: fn, args });
  const calls = [];
  const planned = { [name]: records(name, d, state.ensip25, state.fleet?.names), [subName]: records(subName, d, state.ensip25, state.fleet?.names) };
  planned[subName].text.description = "Trader sub-agent of the Glasshouse agent: same limits, same decision log";
  const preference = concatHex([interopChainId(296)]); // ENSIP-31: native HBAR on Hedera testnet (chain 296)
  for (const [n, r] of Object.entries(planned)) {
    const dn = dns(n);
    calls.push(call("setAddress", [dn, 60n, agentAddr]));                                   // ETH address (ENSIP-1)
    calls.push(call("setAddress", [dn, HEDERA_COIN, agentAddr]));             // Hedera testnet EVM address (ENSIP-11)
    for (const [kk, v] of Object.entries(r.text)) calls.push(call("setText", [dn, kk, v]));
    calls.push(call("setData", [dn, "payment-preference", preference]));                   // ENSIP-31 via ENSIP-24 data
  }
  const { hash } = await send("set records", { address: resolver, abi: resolverAbi, functionName: "multicall", args: [calls] });
  state.tx.records = hash;
  state.records = { [name]: { addr60: agentAddr, addrHedera296: agentAddr, text: planned[name].text, "data:payment-preference": preference },
                    [subName]: { addr60: agentAddr, addrHedera296: agentAddr, text: planned[subName].text, "data:payment-preference": preference } };
  state.registeredAt = new Date().toISOString();
  save(state);
  await verify(state, d);
}

// A fresh client, nothing reused from the write path: every value comes back through the Universal Resolver.
async function verify(state, d) {
  const client = createPublicClient({ chain: sepolia, transport: http(RPC) });
  const out = {};
  let ok = true;
  for (const n of [state.name, state.subname]) {
    const want = state.records[n];
    const got = { text: {} };
    got.addr60 = await client.getEnsAddress({ name: n });
    got.addrHedera296 = await client.getEnsAddress({ name: n, coinType: Number(HEDERA_COIN) });
    for (const kk of Object.keys(want.text)) got.text[kk] = await client.getEnsText({ name: n, key: kk });
    const [res] = await client.readContract({
      address: ENS.universalResolver, abi: urAbi, functionName: "resolve",
      args: [dns(n), encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(n), "payment-preference"] })],
    });
    got["data:payment-preference"] = decodeFunctionResult({ abi: dataAbi, functionName: "data", data: res });
    out[n] = got;
    console.log(`\n${n}`);
    console.log(`  addr(60)        ${got.addr60}`);
    console.log(`  addr(hedera296) ${got.addrHedera296}`);
    for (const [kk, v] of Object.entries(got.text)) console.log(`  text ${kk} = ${String(v).split("\n")[0]}${String(v).includes("\n") ? " ..." : ""}`);
    console.log(`  data payment-preference = ${got["data:payment-preference"]}`);
    if (getAddress(got.addr60) !== getAddress(want.addr60)) ok = false;
    if (getAddress(got.addrHedera296) !== getAddress(want.addrHedera296)) ok = false;
    // Names in the fleet get their own description and agent-context from scripts/ens-upgrades.mjs (fleet step), which reads them back itself.
    const fleetOwned = state.fleet?.names?.includes(n);
    for (const [kk, v] of Object.entries(want.text)) {
      if (fleetOwned && (kk === "description" || kk === "agent-context")) continue;
      if (got.text[kk] !== v) { ok = false; console.log(`  MISMATCH ${kk}`); }
    }
    if (got["data:payment-preference"] !== want["data:payment-preference"]) ok = false;
  }
  state.verified = { ok, at: new Date().toISOString(), resolved: out };
  state.links = { app: `https://sepolia.app.ens.domains/${state.name}`, explorer: `https://sepolia.explorer.ens.domains/${state.name}` };
  save(state);
  console.log(ok ? "\nverify: every record resolved and matched" : "\nverify: MISMATCH, see above");
  if (!ok) process.exitCode = 1;
}

main().catch((e) => { console.error(e.shortMessage ?? e.message); process.exit(1); });
