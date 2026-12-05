#!/usr/bin/env node
// Talks to the Glasshouse MCP server with the official SDK client over Streamable HTTP: lists the tools, calls each one.
//   node scripts/mcp-check.mjs [url]     default https://glasshouse-six-peach.vercel.app/mcp
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.argv[2] ?? "https://glasshouse-six-peach.vercel.app/mcp";
const client = new Client({ name: "glasshouse-mcp-check", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
console.log(`connected to ${url}, protocol ${client.transport?.protocolVersion ?? "negotiated"}, server ${JSON.stringify(client.getServerVersion())}`);

const { tools } = await client.listTools();
console.log(`\ntools (${tools.length}):`);
for (const t of tools) console.log(`  ${t.name}: ${t.description.slice(0, 110)}...`);

const calls = [
  ["get_latest_decision", {}],
  ["get_track_record", { n: 3 }],
  ["get_limits", {}],
  ["how_to_buy_signal", {}],
  ["find_agent", { name: "scout.glasshouse-agent.eth" }],
];
let failed = 0;
for (const [name, args] of calls) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  console.log(`\n== ${name} ${JSON.stringify(args)}${r.isError ? "  (ERROR)" : ""}`);
  console.log(text.length > 1400 ? `${text.slice(0, 1400)}\n...(${text.length} chars)` : text);
  if (r.isError) failed++;
}
// Bad input is refused, not executed.
for (const [name, args] of [["get_track_record", { n: 500 }], ["find_agent", { name: "not an ens name" }]]) {
  const r = await client.callTool({ name, arguments: args }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  console.log(`\n== refused input ${name} ${JSON.stringify(args)}: ${r.isError ? "REFUSED" : "ACCEPTED (unexpected)"} - ${String(r.content?.[0]?.text).slice(0, 120)}`);
  if (!r.isError) failed++;
}
await client.close();
console.log(failed ? `\n${failed} problem(s)` : "\nall tools answered; bad inputs were refused");
process.exit(failed ? 1 : 0);
