// ENSIP-28 (ENS Name Owned Accounts) and ENSIP-24 data-record helpers, plus the ENSIP-31 payment preference reader.
// Spec: https://docs.ens.domains/ensip/28. A name lists accounts under data key accounts[<chainId>] and each account
// proves consent with an EIP-712 signature stored under accounts[<chainId>][<lowercase address>].
import {
  decodeAbiParameters, encodeAbiParameters, encodeFunctionData, decodeFunctionResult, getAddress, namehash, parseAbi, toHex,
} from "viem";
import { recoverTypedDataAddress } from "viem";
import { packetToBytes } from "viem/ens";

export const SEPOLIA = 11155111;
export const UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
export const TWO_YEARS = 2 * 365 * 24 * 3600;

export const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
};

/** The EIP-712 typed data from the spec. ensChainId is the chain the name's records are on (Sepolia here). */
export function consentTypedData({ name, ensChainId = SEPOLIA, accountChainId, account, expiresAt }) {
  return {
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: ensChainId },
    types: CONSENT_TYPES,
    primaryType: "Consent",
    message: { node: namehash(name), accountChainId: BigInt(accountChainId), account: getAddress(account), expiresAt: BigInt(expiresAt) },
  };
}

export const accountsKey = (chainId) => `accounts[${chainId}]`;
export const proofKey = (chainId, account) => `accounts[${chainId}][${account.toLowerCase()}]`;

/** abi.encode(uint256 expiresAt, bytes signature), the proof record value. */
export const encodeProof = (expiresAt, signature) =>
  encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [BigInt(expiresAt), signature]);

/** abi.encode(address, ...), the accounts[<chain>] listing value. */
export const encodeAccounts = (accounts) => encodeAbiParameters(accounts.map(() => ({ type: "address" })), accounts.map((a) => getAddress(a)));

export function decodeAccounts(hex) {
  const bytes = (hex.length - 2) / 2;
  if (bytes === 0 || bytes % 32 !== 0) return [];
  const n = bytes / 32;
  return [...decodeAbiParameters(Array(n).fill({ type: "address" }), hex)].map((a) => getAddress(a));
}

/** Signs the consent message with a viem account (an EOA signer). */
export async function signConsent(signer, params) {
  return signer.signTypedData(consentTypedData({ ...params, account: signer.address }));
}

/**
 * Verifies one account's proof the way the spec orders it. Returns { ok, reason }.
 * `hasCode(account)` tells whether the account has code on its own chain; an account with code is checked with ERC-1271
 * through `verify1271(typedData, signature)`, otherwise by ecrecover.
 */
export async function verifyConsent({ name, ensChainId = SEPOLIA, accountChainId, account, proof, now = Math.floor(Date.now() / 1000), hasCode, verify1271 }) {
  if (!proof || proof === "0x") return { ok: false, reason: "no proof record" };
  let expiresAt, signature;
  try { [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], proof); }
  catch { return { ok: false, reason: "proof record is not abi.encode(uint256,bytes)" }; }
  if (expiresAt === 0n) return { ok: false, reason: "expiresAt is zero" };
  if (!signature || signature === "0x") return { ok: false, reason: "empty signature" };
  if (BigInt(now) >= expiresAt) return { ok: false, reason: `expired at ${new Date(Number(expiresAt) * 1000).toISOString()}` };
  if (expiresAt > BigInt(now + TWO_YEARS)) return { ok: false, reason: "expiresAt is more than two years away" };
  const td = consentTypedData({ name, ensChainId, accountChainId, account, expiresAt });
  const code = hasCode ? await hasCode(account) : false;
  if (code) {
    if (!verify1271) return { ok: false, reason: "account has code and no ERC-1271 verifier was given" };
    const good = await verify1271(td, signature).catch(() => false);
    return good ? { ok: true, signer: getAddress(account), expiresAt: Number(expiresAt), method: "erc1271" } : { ok: false, reason: "ERC-1271 rejected the signature" };
  }
  let recovered;
  try { recovered = await recoverTypedDataAddress({ ...td, signature }); }
  catch { return { ok: false, reason: "signature is malformed" }; }
  if (getAddress(recovered) !== getAddress(account)) return { ok: false, signer: getAddress(recovered), expiresAt: Number(expiresAt), reason: `the consent was signed by ${getAddress(recovered)}, a key that does not control the listed account ${getAddress(account)}` };
  return { ok: true, signer: getAddress(recovered), expiresAt: Number(expiresAt), method: "ecrecover" };
}

const urAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
const dnsName = (name) => toHex(packetToBytes(name));

/** Reads an ENSIP-24 data record through the Universal Resolver. Returns "0x" when unset. */
export async function readData(client, name, key, ur = UNIVERSAL_RESOLVER) {
  const calldata = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(name), key] });
  const [res] = await client.readContract({ address: ur, abi: urAbi, functionName: "resolve", args: [dnsName(name), calldata] });
  return decodeFunctionResult({ abi: dataAbi, functionName: "data", data: res });
}

/** Every account the name lists on a chain, each with its verification result. */
export async function verifiedAccounts({ client, name, accountChainId, ensChainId = SEPOLIA, now, hasCode, verify1271 }) {
  const listed = decodeAccounts(await readData(client, name, accountsKey(accountChainId)));
  const out = [];
  for (const account of listed) {
    const proof = await readData(client, name, proofKey(accountChainId, account));
    out.push({ account, ...(await verifyConsent({ name, ensChainId, accountChainId, account, proof, now, hasCode, verify1271 })) });
  }
  return out;
}

/** ERC-7930 chain identifier (zero-length address = the chain's native asset) for an eip155 chain. */
export function interopChainId(chainId) {
  const ref = BigInt(chainId).toString(16);
  const refHex = (ref.length % 2 ? "0" : "") + ref;
  return `0x00010000${(refHex.length / 2).toString(16).padStart(2, "0")}${refHex}00`;
}

/** ERC-7930 interoperable address (version 1, eip155) for a contract, as used in ENSIP-25 keys. */
export function interopAddress(chainId, address) {
  const ref = BigInt(chainId).toString(16);
  const refHex = (ref.length % 2 ? "0" : "") + ref;
  return `0x00010000${(refHex.length / 2).toString(16).padStart(2, "0")}${refHex}14${address.toLowerCase().slice(2)}`;
}

/** Splits an ENSIP-31 payment-preference value into its ERC-7930 entries (hex strings), or null if malformed. */
export function parsePaymentPreference(hex) {
  const b = hex.slice(2);
  const entries = [];
  let i = 0;
  while (i < b.length) {
    if (b.length - i < 10) return null;
    const refLen = parseInt(b.slice(i + 8, i + 10), 16);
    const addrLenAt = i + 10 + refLen * 2;
    if (b.length < addrLenAt + 2) return null;
    const addrLen = parseInt(b.slice(addrLenAt, addrLenAt + 2), 16);
    const end = addrLenAt + 2 + addrLen * 2;
    if (b.length < end) return null;
    entries.push("0x" + b.slice(i, end));
    i = end;
  }
  return entries;
}
