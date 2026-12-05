import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import { createTools, shapeEntry, summarize, checksFor, MAX_ENTRIES } from "../src/mcp-tools.mjs";
import { createMcpHandler } from "../src/mcp.mjs";

const d = { agent: { id: "0.0.11718009" }, topic: "0.0.11718025", policy: "0x1988", policyId: "0.0.11718023" };
const entry = (seq, action, verdict, extra = {}) => ({ seq, at: `${seq}.1`, body: { decided: { action, amountHbar: 0.1, reason: "r".repeat(3000), model: "m" }, chain: { verdict, rule: null, tx: "0xabc", id: seq, ...extra } } });
const entries = [entry(5, "buy_usdc", "executed"), entry(4, "hold", "held position (no trade)"), entry(3, "hold", "held position (no trade)")];
const calls = [];
const deps = {
  d, origin: "https://example.test", signalPriceTinybar: "5000000",
  logEntries: async () => entries,
  readLimits: async () => ({ maxTradeHbar: 1 }),
  verifyAgentName: async (n) => { calls.push(n); return { name: n, endpoint: "https://x/y", records: { "network.hedera.account": "0.0.1" }, accounts: [{ evm: "0xa", hederaId: "0.0.1", consent: { valid: true, expiresAt: "2027-01-01", signer: "0xa", reason: null } }], paymentPreference: { raw: "0x0001000002012800", acceptsHbarOnHedera: true }, agentStatus: null }; },
};
const tools = createTools(deps);

test("get_latest_decision returns the newest entry, shaped, with the reason capped", async () => {
  const r = await tools.get_latest_decision();
  assert.equal(r.hcsSeq, 5);
  assert.equal(r.action, "buy_usdc");
  assert.equal(r.chain.verdict, "executed");
  assert.equal(r.chain.tx, "0xabc");
  assert.ok(r.reason.length < 1600);
});

test("get_track_record counts by action and verdict and caps N at the maximum", async () => {
  const r = await tools.get_track_record({ n: 2 });
  assert.deepEqual(r.byAction, { buy_usdc: 1, hold: 2 });
  assert.equal(r.byVerdict["held position (no trade)"], 2);
  assert.equal(r.last.length, 2);
  assert.equal((await tools.get_track_record({ n: 9999 })).last.length, 3); // capped at MAX_ENTRIES, only 3 exist
  assert.equal((await tools.get_track_record({ n: -4 })).last.length, 1);
  assert.equal(MAX_ENTRIES, 20);
});

test("empty log gives an error object, not a crash", async () => {
  const empty = createTools({ ...deps, logEntries: async () => [] });
  assert.match((await empty.get_latest_decision()).error, /no decision/);
});

test("how_to_buy_signal describes the purchase from the deployment, never pays", async () => {
  const r = await tools.how_to_buy_signal();
  assert.equal(r.endpoint, "https://example.test/signal");
  assert.equal(r.payTo, "0.0.11718009");
  assert.equal(r.priceHbar, 0.05);
  assert.ok(r.steps.length >= 6);
});

test("find_agent validates the name, then reports checks", async () => {
  await assert.rejects(tools.find_agent({ name: "not an ens name" }), /name must look like/);
  await assert.rejects(tools.find_agent({}), /name must look like/);
  assert.equal(calls.length, 0, "an invalid name never reaches the resolver");
  const r = await tools.find_agent({ name: "Scout.Glasshouse-Agent.eth" });
  assert.equal(calls[0], "scout.glasshouse-agent.eth");
  assert.equal(r.allChecksPass, true);
  assert.equal(r.checks.length, 6);
});

test("checksFor fails an account whose consent is invalid", () => {
  const bad = checksFor({ endpoint: "e", records: { "network.hedera.account": "0.0.1" }, accounts: [{ evm: "0xa", hederaId: "0.0.1", consent: { valid: false, reason: "expired" } }], paymentPreference: { acceptsHbarOnHedera: true } });
  assert.equal(bad.find((c) => c.check === "ENSIP-28 signed consent valid").pass, false);
  assert.equal(bad.find((c) => c.check === "published account is a consented account").pass, false);
  assert.equal(summarize([]).byAction && Object.keys(summarize([]).byAction).length, 0);
  assert.equal(shapeEntry({ seq: 1, at: "x", body: { decided: "hold" } }).reason, "hold");
});

test("the MCP endpoint speaks Streamable HTTP: lists five read-only tools, refuses GET, refuses bad input", async () => {
  const app = express();
  app.all("/mcp", express.json(), createMcpHandler(deps));
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    const url = `http://127.0.0.1:${srv.address().port}/mcp`;
    assert.equal((await fetch(url)).status, 405);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const { tools: list } = await client.listTools();
    assert.deepEqual(list.map((t) => t.name).sort(), ["find_agent", "get_latest_decision", "get_limits", "get_track_record", "how_to_buy_signal"]);
    assert.ok(list.every((t) => t.annotations?.readOnlyHint === true));
    const ok = await client.callTool({ name: "get_limits", arguments: {} });
    assert.match(ok.content[0].text, /maxTradeHbar/);
    const bad = await client.callTool({ name: "get_track_record", arguments: { n: 500 } }).catch((e) => ({ isError: true, e }));
    assert.equal(bad.isError, true);
    await client.close();
  } finally { srv.close(); }
});
