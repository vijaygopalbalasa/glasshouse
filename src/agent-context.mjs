// The ENSIP-26 agent-context text for glasshouse-agent.eth: the entry point that points at every other record.
// d is deployments/testnet.json, reg is the ensip25 block of deployments/ens-sepolia.json (or undefined before it exists).
export function agentContext(d, site, reg, fleet) {
  const lines = [
    `# Glasshouse trading agent`,
    ``,
    `I trade HBAR/USDC on Hedera testnet under limits enforced by a smart contract, and every decision I make is written to a public HCS topic.`,
    ``,
    `- Hedera account: ${d.agent.id} (${d.agent.evm})`,
    `- Policy contract: ${d.policyId} (${d.policy})`,
    `- Decision log (HCS topic): ${d.topic}`,
    `- Paid signal: GET ${site}/signal, x402, 0.05 HBAR, hedera:testnet`,
    `- Track record: ${site}`,
    `- MCP: ${site}/mcp (Streamable HTTP, read-only tools, no auth: get_latest_decision, get_track_record, get_limits, how_to_buy_signal, find_agent)`,
  ];
  if (reg) lines.push(`- ERC-8004: agent ${reg.agentId} on eip155:11155111:${reg.registry} (record agent-registration[...][${reg.agentId}])`);
  if (fleet?.length) lines.push(`- Fleet: ${fleet.join(", ")}`);
  lines.push(
    `- Accounts: accounts[296] lists ${d.agent.id} with its signed consent (ENSIP-28)`,
    `- Payment: payment-preference (ENSIP-31), native HBAR on Hedera testnet`,
    `- Status: agent-status, kept by the agent's own key (it may set only that record)`,
  );
  return lines.join("\n");
}
