// The read-only tools the Glasshouse MCP server offers. Pure handlers: every data source is passed in, so tests can fake
// them. Nothing here signs, sends a transaction or pays; the only network access is reads.
import { createPublicClient, http } from "viem";
import { hederaTestnet } from "./config.mjs";

export const MAX_ENTRIES = 20;
const ENS_NAME = /^(?=.{3,100}$)[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/;
const clip = (s, n = 1500) => (typeof s === "string" && s.length > n ? `${s.slice(0, n)}...` : s);

/** One HCS log entry reduced to what a caller needs. */
export function shapeEntry(e) {
  const b = e.body ?? {};
  const dec = typeof b.decided === "object" && b.decided ? b.decided : {};
  return {
    hcsSeq: e.seq,
    consensusTime: e.at,
    action: dec.action ?? null,
    amountHbar: dec.amountHbar ?? null,
    reason: clip(dec.reason ?? (typeof b.decided === "string" ? b.decided : null)),
    model: dec.model ?? null,
    chain: b.chain ? { verdict: b.chain.verdict ?? null, rule: b.chain.rule ?? null, tx: b.chain.tx ?? null, onChainId: b.chain.id ?? null } : null,
  };
}

export function summarize(entries) {
  const byAction = {}, byVerdict = {};
  for (const e of entries) {
    const s = shapeEntry(e);
    const a = s.action ?? "unknown"; byAction[a] = (byAction[a] ?? 0) + 1;
    const v = s.chain?.verdict ?? "no on-chain verdict"; byVerdict[v] = (byVerdict[v] ?? 0) + 1;
  }
  return { byAction, byVerdict };
}

/** The checks find_agent reports, from a verifyAgentName result (src/ens.mjs). */
export function checksFor(r) {
  const acc = r.accounts ?? [];
  return [
    { check: "endpoint published", pass: !!r.endpoint, detail: r.endpoint ?? "no agent-endpoint[x402] record" },
    { check: "Hedera account published", pass: !!r.records?.["network.hedera.account"], detail: r.records?.["network.hedera.account"] ?? "no network.hedera.account record" },
    { check: "ENSIP-28 accounts listed", pass: acc.length > 0, detail: acc.length ? acc.map((a) => `${a.evm} (${a.hederaId ?? "no Hedera id"})`).join(", ") : "no accounts[296] record" },
    { check: "ENSIP-28 signed consent valid", pass: acc.length > 0 && acc.every((a) => a.consent.valid), detail: acc.map((a) => a.consent.valid ? `valid until ${a.consent.expiresAt}` : `invalid: ${a.consent.reason}`).join("; ") || "nothing to check" },
    { check: "published account is a consented account", pass: acc.some((a) => a.consent.valid && a.hederaId && a.hederaId === r.records?.["network.hedera.account"]), detail: "network.hedera.account must be one of the accounts that signed consent" },
    { check: "ENSIP-31 accepts native HBAR on Hedera testnet", pass: !!r.paymentPreference?.acceptsHbarOnHedera, detail: r.paymentPreference?.raw ?? "no payment-preference record" },
  ];
}

/** deps: { d (deployments/testnet.json), origin, logEntries(), readLimits(), verifyAgentName(name), signalPriceTinybar } */
export function createTools(deps) {
  const { d, origin } = deps;
  return {
    async get_latest_decision() {
      const [latest] = await deps.logEntries();
      return latest ? shapeEntry(latest) : { error: "no decision logged yet" };
    },
    async get_track_record({ n = 5 } = {}) {
      const count = Math.min(Math.max(Math.trunc(Number(n)) || 5, 1), MAX_ENTRIES);
      const entries = await deps.logEntries();
      return { totalEntries: entries.length, ...summarize(entries), topic: d.topic, last: entries.slice(0, count).map(shapeEntry) };
    },
    async get_limits() { return deps.readLimits(); },
    async how_to_buy_signal() {
      const tinybar = String(deps.signalPriceTinybar);
      return {
        endpoint: `${origin}/signal`,
        method: "GET",
        protocol: "x402 (exact scheme)",
        network: "hedera:testnet",
        asset: "HBAR (0.0.0)",
        priceTinybar: tinybar,
        priceHbar: Number(tinybar) / 1e8,
        payTo: d.agent.id,
        ensName: "glasshouse-agent.eth (Sepolia, ENSv2)",
        steps: [
          "1. Resolve glasshouse-agent.eth on Sepolia through the Universal Resolver 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe.",
          "2. Read text agent-endpoint[x402] and network.hedera.account.",
          "3. Read data accounts[296] and, for each account, accounts[296][<lowercase address>]; check the EIP-712 Consent signature (ENSIP-28) and that it has not expired.",
          "4. Read data payment-preference (ENSIP-31) and require native HBAR on eip155:296 (0x0001000002012800).",
          "5. GET the endpoint without paying: expect HTTP 402 with a PAYMENT-REQUIRED header; refuse unless network is hedera:testnet, asset 0.0.0, payTo is the consented Hedera account and the amount is within your cap.",
          "6. Pay with an x402 client and read the signal. Or call find_agent(name) to run steps 1 to 4.",
          "Reference buyer: scripts/buy-signal.mjs in the repo. This tool only describes the purchase; it never pays.",
        ],
      };
    },
    async find_agent({ name }) {
      const n = String(name ?? "").trim().toLowerCase();
      if (!ENS_NAME.test(n)) throw new Error("name must look like glasshouse-agent.eth (letters, digits, hyphens, ending in .eth)");
      const r = await deps.verifyAgentName(n);
      return { name: r.name, endpoint: r.endpoint, hederaAccount: r.records?.["network.hedera.account"] ?? null, accounts: r.accounts, paymentPreference: r.paymentPreference, agentStatus: r.agentStatus, checks: checksFor(r), allChecksPass: checksFor(r).every((c) => c.pass) };
    },
  };
}

/** Live limits read from the policy contract on Hedera (read-only calls). */
export function makeReadLimits(d, abi, client = createPublicClient({ chain: hederaTestnet, transport: http() })) {
  return async () => {
    const [limits, spent, paused] = await Promise.all([
      client.readContract({ address: d.policy, abi, functionName: "limits" }),
      client.readContract({ address: d.policy, abi, functionName: "spentToday" }),
      client.readContract({ address: d.policy, abi, functionName: "paused" }),
    ]);
    const hb = (t) => Number(t) / 1e8;
    return { policy: d.policyId, policyEvm: d.policy, network: "hedera:testnet", maxTradeHbar: hb(limits[0]), dailyCapHbar: hb(limits[1]), approvalAboveHbar: hb(limits[2]), spentTodayHbar: hb(spent), paused, readAt: new Date().toISOString() };
  };
}
