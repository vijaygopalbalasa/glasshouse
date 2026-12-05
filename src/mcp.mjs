// Remote MCP server (Streamable HTTP, stateless: one server per request, which suits Vercel) over the read-only tools in
// ./mcp-tools.mjs. Free, no keys, no write path: no tool signs, sends or pays anything.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createTools, MAX_ENTRIES } from "./mcp-tools.mjs";

const asContent = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: undefined });
const failure = (e) => ({ isError: true, content: [{ type: "text", text: String(e?.message ?? e).slice(0, 300) }] });

export function buildMcpServer(deps) {
  const t = createTools(deps);
  const server = new McpServer({ name: "glasshouse", version: "1.0.0" });
  const wrap = (fn) => async (args) => { try { return asContent(await fn(args ?? {})); } catch (e) { return failure(e); } };
  const readOnly = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("get_latest_decision", {
    description: "The trading agent's most recent logged decision, read from its public HCS topic: action (buy_usdc, sell_usdc or hold), amount in HBAR, the agent's written reason, the model, the policy contract's on-chain verdict (executed, held for the owner, refused) with the rule that applied, the Hedera transaction hash, and the HCS sequence number. Read-only.",
    inputSchema: {}, annotations: readOnly,
  }, wrap(t.get_latest_decision));
  server.registerTool("get_track_record", {
    description: `Counts of every decision the agent has logged (by action and by on-chain verdict) plus its last N log entries in the same shape as get_latest_decision. N is 1 to ${MAX_ENTRIES}, default 5. Read-only.`,
    inputSchema: { n: z.number().int().min(1).max(MAX_ENTRIES).optional().describe(`how many recent entries, 1 to ${MAX_ENTRIES}`) }, annotations: readOnly,
  }, wrap(t.get_track_record));
  server.registerTool("get_limits", {
    description: "The policy contract's live limits, read from Hedera testnet right now: largest single trade, daily cap, size above which the owner must approve, HBAR spent today, and whether the contract is paused. All amounts in HBAR. Read-only.",
    inputSchema: {}, annotations: readOnly,
  }, wrap(t.get_limits));
  server.registerTool("how_to_buy_signal", {
    description: "How to buy the agent's paid signal: the x402 endpoint, price in HBAR and tinybar, the payTo Hedera account, the network, and the numbered ENS verification steps a buyer should run before paying. Describes the purchase only; it never pays or sends anything.",
    inputSchema: {}, annotations: readOnly,
  }, wrap(t.how_to_buy_signal));
  server.registerTool("find_agent", {
    description: "Look an agent up by its ENS name on Sepolia (ENSv2) and verify it live: endpoint, Hedera account, ENSIP-28 accounts with their signed consent (valid or not, and why), ENSIP-31 payment preference, the agent-status record, and a list of pass/fail checks. Try glasshouse-agent.eth, scout.glasshouse-agent.eth or trader.glasshouse-agent.eth. Read-only; resolves over the Universal Resolver with CCIP-Read off.",
    inputSchema: { name: z.string().min(3).max(100).describe("an ENS name ending in .eth, for example glasshouse-agent.eth") }, annotations: readOnly,
  }, wrap(t.find_agent));
  return server;
}

/** Express handler: POST /mcp. GET and DELETE are not supported in stateless mode. */
export function createMcpHandler(deps) {
  return async (req, res) => {
    if (req.method !== "POST") {
      return res.status(405).set("allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless, use POST" }, id: null });
    }
    const server = buildMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  };
}
