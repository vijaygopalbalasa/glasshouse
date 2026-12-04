// The trader's way to buy the Scout's brief: find the Scout by ENS name, verify it, pay it over x402 from the trader's
// own Hedera account, and return the brief with a record of every check that passed.
//   const { brief, paid, checks } = await buyBrief("scout.glasshouse-agent.eth")
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { key, accountIdOf, MIRROR } from "./config.mjs";
import { verifyAgentName } from "./ens.mjs";

/**
 * @param {string} name  the Scout's ENS name
 * @param {{ payerKeyName?: string, maxTinybar?: bigint, dryRun?: boolean, onCheck?: (msg: string) => void }} opts
 * @returns {Promise<{ brief: object|null, paid: { tinybar: string, settlementTx: string|null, payTo: string, from: string }|null, checks: string[], dryRun?: boolean }>}
 */
export async function buyBrief(name = "scout.glasshouse-agent.eth", { payerKeyName = "agent", maxTinybar = 1_000_000n, dryRun = false, onCheck = () => {} } = {}) {
  const checks = [];
  const pass = (msg) => { checks.push(msg); onCheck(msg); };

  const r = await verifyAgentName(name);
  const endpoint = r.endpoint;
  const scoutId = r.records["network.hedera.account"];
  if (!endpoint || !scoutId) throw new Error(`${name} has no agent-endpoint[x402] or network.hedera.account record`);
  if (!/^https:\/\//.test(endpoint)) throw new Error(`refusing a non-https endpoint: ${endpoint}`);
  pass(`ENS ${name}: agent-endpoint[x402] = ${endpoint}, network.hedera.account = ${scoutId}`);

  const listed = r.accounts.find((a) => a.hederaId === scoutId);
  if (!listed) throw new Error(`refusing to pay: ${name} does not list ${scoutId} under accounts[296] (ENSIP-28)`);
  if (!listed.consent.valid) throw new Error(`refusing to pay: ${scoutId} has no valid consent from ${name} (${listed.consent.reason})`);
  pass(`ENSIP-28: ${listed.evm} (${scoutId}) is listed by ${name} and signed its consent, valid until ${listed.consent.expiresAt}`);

  const mirror = await fetch(`${MIRROR}/accounts/${scoutId}`);
  const mirrorEvm = mirror.ok ? (await mirror.json()).evm_address : null;
  if (!mirrorEvm || mirrorEvm.toLowerCase() !== listed.evm.toLowerCase()) throw new Error(`refusing to pay: ${scoutId} is not the account behind ${listed.evm}`);
  pass(`the mirror node confirms ${scoutId} is ${listed.evm}`);

  if (!r.paymentPreference.acceptsHbarOnHedera) throw new Error(`refusing to pay: ${name} does not list native HBAR on Hedera testnet in payment-preference`);
  pass(`ENSIP-31: ${name} accepts native HBAR on Hedera testnet`);

  const first = await fetch(endpoint);
  if (first.status !== 402) throw new Error(`expected an x402 quote (HTTP 402) from ${endpoint}, got ${first.status}`);
  const quote = JSON.parse(Buffer.from(first.headers.get("payment-required") ?? "", "base64").toString() || "{}");
  const acc = quote.accepts?.[0];
  if (!acc) throw new Error("the quote offers no payment option");
  if (acc.network !== "hedera:testnet") throw new Error(`refusing to pay on ${acc.network}`);
  if (acc.asset !== "0.0.0") throw new Error(`refusing to pay in asset ${acc.asset}; only HBAR`);
  if (acc.payTo !== scoutId) throw new Error(`refusing to pay: the quote pays ${acc.payTo}, but ${name} vouches for ${scoutId}`);
  if (BigInt(acc.amount) > maxTinybar) throw new Error(`refusing to pay ${acc.amount} tinybar, more than ${maxTinybar}`);
  pass(`quote: ${Number(acc.amount) / 1e8} HBAR to ${acc.payTo} on ${acc.network}, within the cap of ${Number(maxTinybar) / 1e8} HBAR`);

  if (dryRun) return { brief: null, paid: null, checks, dryRun: true };

  const payer = privateKeyToAccount(key(payerKeyName)).address;
  const payerId = await accountIdOf(payer);
  if (!payerId) throw new Error(`the payer ${payer} has no Hedera account yet`);
  const signer = createClientHederaSigner(payerId, PrivateKey.fromStringECDSA(key(payerKeyName).replace(/^0x/, "")), { network: "hedera:testnet" });
  // The policy is enforced inside the payment path: nothing is signed unless the requirement is on hedera:testnet, pays the
  // account the name vouches for, and costs at most maxTinybar.
  const inner = new ExactHederaScheme(signer);
  const guarded = Object.create(inner);
  guarded.createPaymentPayload = (version, req, ctx) => {
    if (req.network !== "hedera:testnet") throw new Error(`refusing to pay on ${req.network}`);
    if (req.payTo !== scoutId) throw new Error(`refusing to pay ${req.payTo}: ${name} vouches for ${scoutId}`);
    if (BigInt(req.amount) > maxTinybar) throw new Error(`refusing to pay ${req.amount} tinybar, more than ${maxTinybar}`);
    return inner.createPaymentPayload(version, req, ctx);
  };
  const client = new x402Client().register("hedera:testnet", guarded);
  client.setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: maxTinybar.toString() }] });
  const res = await wrapFetchWithPayment(fetch, client)(endpoint);
  if (!res.ok) throw new Error(`the Scout answered HTTP ${res.status} after payment`);
  const receipt = res.headers.get("payment-response");
  const settlement = receipt ? JSON.parse(Buffer.from(receipt, "base64").toString()) : {};
  const brief = await res.json();
  pass(`paid ${Number(acc.amount) / 1e8} HBAR from ${payerId} to ${acc.payTo}, settlement ${settlement.transaction ?? "recorded"}`);
  return { brief, paid: { tinybar: String(acc.amount), settlementTx: settlement.transaction ?? null, payTo: acc.payTo, from: payerId }, checks };
}
