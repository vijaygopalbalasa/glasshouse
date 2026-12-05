#!/usr/bin/env node
// Glasshouse server: the agent's public track record (HCS log + on-chain decisions, read from the mirror node) and its paid
// signal over x402 on Hedera testnet (0.05 HBAR, paid to the agent's own account, settled by the x402.org facilitator).
//   node src/server.mjs [--port 8787]
import express from "express";
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { decodeEventLog } from "viem";
import { readFileSync } from "node:fs";
import { ROOT, MIRROR, deployment, policyAbi } from "./config.mjs";
import { assembleMessages, fetchTopicMessages } from "./hcs.mjs";
import { verifyAgentName } from "./ens.mjs";
import { buildBrief } from "./scout.mjs";

const portAt = process.argv.indexOf("--port");
const port = Number((portAt > 0 && process.argv[portAt + 1]) || process.env.PORT || 8787);
const d = deployment();
if (!d) throw new Error("deploy first");
const abi = policyAbi();
export const SIGNAL_PRICE_TINYBAR = "5000000"; // 0.05 HBAR
export const BRIEF_PRICE_TINYBAR = "1000000"; // 0.01 HBAR, paid to the Scout
// On Vercel the root route is served by a bundle that may not carry deployments/; a missing file must never take the
// whole server down, so without it only the Scout's route is off.
const scoutDeployment = (() => { try { return JSON.parse(readFileSync(`${ROOT}deployments/scout.json`, "utf8")); } catch { return null; } })();
const TEST_BUYERS = ["0.0.11724541"]; // scripts/buy-signal.mjs runs as this account (keys/buyer.key)

/** The agent's whole HCS log, newest first, chunked messages joined (src/hcs.mjs). Cached for 15 s per instance. */
let logCache = { at: 0, entries: null };
export async function logEntries() {
  if (logCache.entries && Date.now() - logCache.at < 15_000) return logCache.entries;
  const entries = assembleMessages(await fetchTopicMessages(MIRROR, d.topic));
  logCache = { at: Date.now(), entries };
  return entries;
}

/** Decision events of the policy contract, plus the owner's Approved/Rejected answers to held trades, newest first. */
export async function decisions(limit = 50) {
  const r = await fetch(`${MIRROR}/contracts/${d.policy}/results/logs?order=desc&limit=${limit}`);
  const j = await r.json();
  const out = [];
  for (const l of j.logs ?? []) {
    try {
      const ev = decodeEventLog({ abi, data: l.data, topics: l.topics });
      if (ev.eventName === "Approved" || ev.eventName === "Rejected") {
        out.push({ id: Number(ev.args.id), owner: ev.eventName === "Approved" ? "approved" : "rejected", amountOut: ev.args.amountOut?.toString() ?? null, tx: l.transaction_hash, at: l.timestamp });
        continue;
      }
      if (ev.eventName !== "Decision") continue;
      out.push({ id: Number(ev.args.id), verdict: Number(ev.args.verdict), rule: Number(ev.args.rule), kind: Number(ev.args.kind),
        amountIn: ev.args.amountIn.toString(), amountOut: ev.args.amountOut.toString(), reason: ev.args.reason, tx: l.transaction_hash, at: l.timestamp });
    } catch { /* another event */ }
  }
  return out;
}

/** Payments the agent received (HBAR credited to its account), newest first: its earnings. */
export async function earnings(limit = 50) {
  const r = await fetch(`${MIRROR}/transactions?account.id=${d.agent.id}&transactiontype=CRYPTOTRANSFER&order=desc&limit=${limit}`);
  const j = await r.json();
  return (j.transactions ?? []).flatMap((t) => {
    const mine = (t.transfers ?? []).find((x) => x.account === d.agent.id && x.amount > 0);
    if (!mine || t.result !== "SUCCESS") return [];
    const from = (t.transfers ?? []).filter((x) => x.amount < 0 && !/^0\.0\.(\d{1,2}|98|800|801)$/.test(x.account)).map((x) => x.account);
    // Earnings are payments from others: the owner's own top-ups (gas money) and transfers with no payer are not.
    if (!from.length || from.includes(d.owner.id)) return [];
    // Our own test buyer is marked, so the page never passes a self-payment off as outside demand.
    return [{ at: t.consensus_timestamp, tinybar: mine.amount, from, tx: t.transaction_id, testBuyer: from.some((a) => TEST_BUYERS.includes(a)) }];
  });
}

const app = express();
// Vercel reaches the function over http: trust the forwarded proto so the x402 quote names the https resource URL.
app.set("trust proxy", true);
app.use((req, res, next) => { res.set("access-control-allow-origin", "*"); res.set("access-control-expose-headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE"); next(); });

const facilitator = new HTTPFacilitatorClient({
  url: process.env.X402_FACILITATOR ?? "https://x402.org/facilitator",
  timeoutMs: Number(process.env.X402_FACILITATOR_TIMEOUT_MS ?? 8000),
});
const resourceServer = new x402ResourceServer(facilitator).register("hedera:testnet", new ExactHederaScheme());
const paidRoutes = {
  "GET /signal": {
    accepts: [{ scheme: "exact", network: "hedera:testnet", payTo: d.agent.id, price: { amount: SIGNAL_PRICE_TINYBAR, asset: "0.0.0" } }],
    description: "Glasshouse agent's latest decision on HBAR/USDC, with its reason and the on-chain verdict",
    mimeType: "application/json",
  },
};
if (scoutDeployment?.scout?.id) {
  paidRoutes["GET /scout/brief"] = {
    accepts: [{ scheme: "exact", network: "hedera:testnet", payTo: scoutDeployment.scout.id, price: { amount: BRIEF_PRICE_TINYBAR, asset: "0.0.0" } }],
    description: "Scout's market brief on HBAR: price, 1h/24h/7d change, 7-day realized volatility, SaucerSwap pool quotes and reserves, regime label",
    mimeType: "application/json",
  };
}
const httpServer = new x402HTTPResourceServer(resourceServer, paidRoutes);
// The facilitator handshake (its list of supported payment kinds) is done here, not left to the middleware: on Vercel a
// frozen instance could wake with that request already "timed out", and the first paid request after a quiet spell then
// answered 502. It is tried up to 3 times at once and kept once it succeeds; if the facilitator is really down, a paid
// route answers 503 with Retry-After instead of a bare error.
let handshake = null;
async function facilitatorReady() {
  for (let attempt = 1; ; attempt++) {
    try { return await (handshake ??= httpServer.initialize()); }
    catch (e) { handshake = null; if (attempt === 3) throw e; }
  }
}
facilitatorReady().catch(() => {}); // start early; a failure here is simply retried on the first paid request
const paidPaths = new Set(Object.keys(paidRoutes).map((k) => k.split(" ")[1]));
app.use(async (req, res, next) => {
  if (!paidPaths.has(req.path)) return next();
  try { await facilitatorReady(); }
  catch { return res.status(503).set("retry-after", "10").json({ error: "the x402 facilitator is not answering right now; try again in a few seconds" }); }
  next();
});
app.use(paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));

app.get("/scout/brief", async (req, res) => {
  if (!scoutDeployment?.scout) return res.status(503).json({ error: "the Scout is not configured on this server" });
  try { res.json(await buildBrief(scoutDeployment.scout)); }
  catch (e) { res.status(502).json({ error: `brief unavailable just now: ${String(e.message).slice(0, 160)}` }); }
});

app.get("/signal", async (req, res) => {
  const [latest] = await logEntries();
  res.json({ agent: d.agent.id, policy: d.policy, topic: d.topic, signal: latest?.body?.decided ?? null, sawAt: latest?.body?.t ?? null, chain: latest?.body?.chain ?? null, hcsSeq: latest?.seq ?? null });
});

app.get("/api/track", async (req, res) => {
  try {
    const [log, decs, earned] = await Promise.all([logEntries(), decisions(100), earnings(50)]);
    res.json({ deployment: d, log: log.slice(0, 100), logTotal: log.length, decisions: decs, earnings: earned, signalPriceTinybar: SIGNAL_PRICE_TINYBAR });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Find an agent by its ENS name and verify it, live from Sepolia (src/ens.mjs): the same reads the buyer makes before
// it pays. Only ENS and Hedera reads happen here; the endpoint's x402 quote is fetched by the visitor's browser.
const ENS_NAME = /^(?=.{3,100}$)[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/;
const ensCache = new Map();
app.get("/api/ens", async (req, res) => {
  const name = String(req.query.name ?? "").trim().toLowerCase();
  if (!ENS_NAME.test(name)) return res.status(400).json({ error: "give an ENS name such as glasshouse-agent.eth (letters, digits, hyphens, ending in .eth)" });
  const hit = ensCache.get(name);
  if (hit && Date.now() - hit.at < 30_000) return res.json(hit.result);
  try {
    const result = await verifyAgentName(name);
    ensCache.set(name, { at: Date.now(), result });
    if (ensCache.size > 200) ensCache.delete(ensCache.keys().next().value);
    res.json(result);
  } catch (e) { res.status(502).json({ error: `could not read ${name} from Sepolia just now: ${String(e.shortMessage ?? e.message).slice(0, 160)}` }); }
});

// Remote MCP server (read-only tools). Loaded defensively: if it cannot load, only /mcp is off, never the rest of the site.
let mcpHandler = null;
try {
  const { createMcpHandler } = await import("./mcp.mjs");
  const { makeReadLimits } = await import("./mcp-tools.mjs");
  mcpHandler = createMcpHandler({
    d, origin: process.env.PUBLIC_ORIGIN ?? "https://glasshouse-six-peach.vercel.app", logEntries, signalPriceTinybar: SIGNAL_PRICE_TINYBAR,
    readLimits: makeReadLimits(d, abi), verifyAgentName,
  });
} catch (e) { console.error(`MCP disabled: ${e.message}`); }
app.all("/mcp", express.json({ limit: "64kb" }), (req, res) => (mcpHandler ? mcpHandler(req, res) : res.status(503).json({ error: "MCP is not configured on this instance" })));

// Locally the server also serves the page; on Vercel public/ is served as static files.
app.use(express.static(`${ROOT}public`));
// On Vercel "/" reaches this function; hand back the static page it serves at /index.html.
// The origin is fixed (never taken from request headers) and redirects are not followed.
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN ?? "https://glasshouse-six-peach.vercel.app";
let indexCache = null;
app.get("/", async (req, res) => {
  try {
    if (!indexCache) {
      const r = await fetch(`${PUBLIC_ORIGIN}/index.html`, { redirect: "manual" });
      if (!r.ok) throw new Error(`status ${r.status}`);
      indexCache = await r.text();
    }
    res.type("html").send(indexCache);
  } catch { res.redirect(302, "/index.html"); }
});
app.use((req, res) => res.status(404).json({ error: "not found", path: req.path }));
if (process.argv[1]?.endsWith("server.mjs")) app.listen(port, () => console.log(`glasshouse server on :${port} (signal ${Number(SIGNAL_PRICE_TINYBAR) / 1e8} HBAR to ${d.agent.id})`));
export default app;
