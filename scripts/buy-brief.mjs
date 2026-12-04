#!/usr/bin/env node
// The trader buys the Scout's brief: finds it by ENS name, verifies it, pays 0.01 HBAR over x402 from the agent's account.
//   node scripts/buy-brief.mjs [scout.glasshouse-agent.eth]      DRY_RUN=1 stops before paying
import { buyBrief } from "../src/scout-client.mjs";

const name = process.argv[2] ?? "scout.glasshouse-agent.eth";
console.log(`finding ${name} on Sepolia ENSv2`);
const out = await buyBrief(name, { dryRun: !!process.env.DRY_RUN, onCheck: (m) => console.log(`  PASS  ${m}`) }).catch((e) => { console.error(`REFUSED: ${e.message}`); process.exit(1); });
if (out.dryRun) { console.log("DRY_RUN: every check passed, not paying"); process.exit(0); }
console.log(`\nsettlement tx: ${out.paid.settlementTx}`);
console.log(JSON.stringify(out.brief, null, 2));
