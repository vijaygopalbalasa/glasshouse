# Glasshouse

An AI trading agent on Hedera that you can audit before you trust it. It trades its owner's HBAR inside limits a contract
enforces, writes every decision with its reason to a public Hedera Consensus Service topic, and sells its latest signal
over x402 to anyone who finds it by its ENS name.

Built from scratch at ETHGlobal Agentic Markets (Dec 3 to 6, 2026). Testnet only.

- Track record (live): https://glasshouse-six-peach.vercel.app
- Policy contract: [0.0.11718023](https://hashscan.io/testnet/contract/0x1988c9c4038c4ae31383074fc666127e1750a1b4) (Hedera testnet; source verified on Sourcify, full match, so HashScan decodes every call and event)
- Decision log: HCS topic [0.0.11718025](https://hashscan.io/testnet/topic/0.0.11718025)
- Agent account: [0.0.11718009](https://hashscan.io/testnet/account/0.0.11718009)
- ENS name: `glasshouse-agent.eth` on Sepolia (ENSv2)

## Try it in two minutes

1. Open the [live track record](https://glasshouse-six-peach.vercel.app): the latest decision with the model's reason, and every
   decision below it linked to its HashScan transaction and HCS message.
2. In **Check it by name** on the same page, run `glasshouse-agent.eth` (every row passes), then `impostor.glasshouse-agent.eth`
   (it copies every record, but its consent is signed by the wrong key, so it fails).
3. See what the name publishes, read live from Sepolia: `node scripts/ens-records.mjs` (endpoints, the ERC-8004 link checked
   against the registry, the signed consent, the payment preference, the fleet subnames).
4. Ask the agent over MCP: `node scripts/mcp-check.mjs` (connects to the live server and calls its five read-only tools).
5. Go through a buyer's checks without paying: `DRY_RUN=1 node scripts/buy-signal.mjs glasshouse-agent.eth`, and again with
   `impostor.glasshouse-agent.eth`, which stops before paying.

Scripts 3 to 5 need only `npm install`; they read public chains and sign nothing.

## What it does

1. Every cycle (20 minutes) the agent reads the live HBAR price with its 1h and 24h change, recent crypto headlines,
   the SaucerSwap pool's live quote in both directions, what a buy and a sell would cost it in gas, its treasury and the
   owner's limits.
2. A language model decides: buy USDC, sell USDC back to HBAR, or hold, with a one or two sentence reason. Its standing
   mandate: make every trade worth more than it costs, so compare what the pool pays with the market value given up,
   subtract the gas, weigh where HBAR is heading, and trade only when the edge clearly beats the gas, sized within the
   limits; keep HBAR for gas. The answer is validated; anything malformed becomes a hold. Headlines are passed as
   untrusted data and cannot instruct the agent. The prompt is in `src/brain.mjs` and `node src/agent.mjs --dry` prints it.
   - How the mandate got here, plainly: until Dec 4 the prompt had no pool quote or gas figure, and the model held every
     cycle. We added both; the model then called the pool's 50x gap a testnet artifact and held (HCS #40). We revised the
     mandate twice that day: value both tokens at mainnet prices as a rehearsal, and treat a pool-versus-market gap as the
     edge to look for. From the next cycle it traded (HCS #41).
3. The trade goes to the **GlassPolicy** contract, which holds the owner's funds. The contract executes it on SaucerSwap,
   holds it for the owner if it is large, or refuses it, and emits a `Decision` with the rule that decided.
4. The agent writes what it saw, what it decided, why, and what the chain did to its HCS topic.
5. The owner approves or rejects held trades (`scripts/review.mjs`); the page shows each answer.
6. The latest signal costs 0.05 HBAR over x402, paid to the agent's own Hedera account.

## The rules it cannot break (GlassPolicy)

The agent's key can only call `buy` and `sell` on the policy for the owner's funds:

- At most N HBAR per trade and M HBAR per UTC day (held trades reserve the budget; a rejected trade releases it).
- Only tokens on the owner's allowlist.
- Trades above a threshold wait for the owner to approve or reject them.
- The owner can pause it. The contract never blocks selling back to HBAR: pause and the caps do not apply to sells.
  (On testnet a sell costs about 1.6M gas, which the agent must be able to pay.)
- The agent cannot withdraw the owner's funds, change its limits or approve its own trades.

Live limits: 1 HBAR per trade, 3 HBAR per UTC day, owner approval above 0.6 HBAR.

Tests: `cd contracts && forge test` (11 tests including a fuzz of the daily cap) and `bash mutants.sh`, which plants six
bugs in the contract one at a time (no daily cap, no per-trade cap, no owner hold, pause ignored, a rejected trade keeps
its budget, anyone may act as the agent) and checks that the tests fail for each: 6 of 6 caught. Node: `node --test test/*.test.mjs`.

## What has happened on testnet so far

All of it is on the page and on HashScan. Plainly:

- **The model's own trades.** It weighs the pool's live quote against the mainnet price and the gas a trade costs. From
  Dec 4 it has repeatedly decided to buy USDC with 0.5 to 0.6 HBAR, each executed; the first two are
  [0x3cfc976d](https://hashscan.io/testnet/transaction/0x3cfc976d66bc8c255e1e5b83a3a036075e3ed5663573832db002afe58a4de04a) and
  [0xe25a2413](https://hashscan.io/testnet/transaction/0xe25a24137e73d884bfae373aca38aec292ef0529853a6102f81c03c0d696a2de),
  and the page lists every one. Its reason: the testnet pool pays about 2.5 USDC per HBAR, about 50 times the market
  price, so the edge beats the gas. It sizes each at or under 0.6 HBAR, the most it can trade without waiting for the
  owner, and keeps HBAR back for gas. It also held when the trade would not pay for itself (HCS #50: too little treasury
  left after gas). Before Dec 4 it held for every cycle, explaining why each time.
  - Read the gas line with care: a buy costs about 0.47 HBAR of gas against a 0.5 to 0.6 HBAR trade. Counted in testnet
    HBAR that is most of the trade; it pays only because the pool overpays for HBAR in USDC about 50 times, valued at
    mainnet prices as the mandate says. With a fairly priced pool the same rule would almost never trade.
  - Two answers were cut off before the thinking-budget fix (Dec 4) and logged as holds (HCS #5, #49); one reason has a
    stray non-English word (HCS #23). They stay on HCS as logged.
- **Compromised-agent tests** (decisions injected on purpose, labelled as such on HCS):
  - 5 HBAR: refused on chain, over the per-trade cap.
  - 0.3 HBAR: executed on SaucerSwap.
  - 0.8 HBAR: held for the owner, then approved with `scripts/review.mjs`, buying 2.0028 USDC.
- **Selling** has not run live yet. Pause and the caps never block it (Foundry tests). On testnet a sell needs about
  1.6M gas, about 2.9 HBAR, because the SaucerSwap V1 router unwraps WHBAR. That is more than the agent holds for gas now,
  so it says so and holds instead.
- **The paid signal** has been bought only by our own test buyer key so far (0.05 HBAR each, x402, settled by the
  x402.org facilitator). The page labels those payments as ours. No outside buyers yet.
- **Prices.** The testnet SaucerSwap pool does not track the market (about 2.5 USDC per HBAR against a real price near
  0.05), so no profit figure here means anything on mainnet. On mainnet the same rule, trade only when the edge beats
  the gas, would rarely fire.

## Find it by name, pay it, read the signal

The agent's identity is `glasshouse-agent.eth` on Sepolia (ENSv2). Its name is how other agents find it, verify it and pay it:

| What the name says | Standard | Proof |
|---|---|---|
| What the agent is and how to reach it: `agent-context`, `agent-endpoint[web]`, `agent-endpoint[x402]` | ENSIP-26 | read live on the site |
| The Hedera account it operates, listed under `accounts[296]`, with that account's own EIP-712 signature consenting to be listed (`accounts[296][0xe1b2...]`) | ENSIP-28 | consent tx [0x6ea7370b](https://sepolia.etherscan.io/tx/0x6ea7370b489326442b486eb5980d0623ac95929f40ea688958e6de3e48f54680); the site recovers the signer live |
| It wants to be paid in native HBAR on Hedera testnet (`payment-preference`) | ENSIP-31 | read live on the site |
| Its entry in the official ERC-8004 identity registry on Sepolia (agent 11601), linked from the name with `agent-registration[<registry>][11601]` | ENSIP-25 | [0x195a04b2](https://sepolia.etherscan.io/tx/0x195a04b21c33424d8d5e1bbdb4d54db0040e1ece17855980b5e3173f2b6555a2); registration file at `/agent.json` |
| `agent-status`: its latest on-chain decision, written by the agent's own key, which the owner allowed to set that one record and nothing else (ENSv2 record-scoped roles) | ENSv2 access control | grant [0x60dd8218](https://sepolia.etherscan.io/tx/0x60dd8218173061314207183226365126062ff434eb54d604f39d81c76f58f3a8); the same key's attempt to set `url` was mined and reverted on chain with `EACUnauthorizedAccountRoles`, status 0, and `url` is unchanged: [0x10d3ead4](https://sepolia.etherscan.io/tx/0x10d3ead41d1e4a3ac76dd3150bc26a80e0a7847ec9620feca746415a8c03dea1). That shows the role covers `agent-status` only, enforced by the contract and not by our script |

Check any name live on the site ("Check it by name before you pay"): the page reads the records from Sepolia and runs the
buyer's checks, including the endpoint's live x402 quote. The buyer script knows only the name:

```
node scripts/buy-signal.mjs glasshouse-agent.eth      # DRY_RUN=1 runs every check and stops before paying
```

It refuses to pay unless: the name publishes an https x402 endpoint; the quote pays the Hedera account the name vouches for;
that account is listed under ENSIP-28 with a valid, unexpired consent signature; the name's ENSIP-31 preference includes
native HBAR on Hedera; the network is `hedera:testnet`; and the price is at most 0.05 HBAR. The payment scheme itself and
the x402 client's spend controls enforce the payee, network and cap again at signing time. ENS reads run with CCIP-Read
off. The agent updates `agent-status` after each decision that reaches the chain.

## Two agents: the trader pays the Scout for its data

The trader does not only sell data; it buys some. The **Scout** is a second agent with its own Hedera account
(0.0.11727205) and its own ENS name in the same namespace: the fleet is `trader.glasshouse-agent.eth` and
`scout.glasshouse-agent.eth`, each with its own ENSIP-28 consent, listed in the parent's `agent-context`. The Scout sells a
market brief at `/scout/brief` for 0.01 HBAR over x402: the 7-day change and realized volatility, the pool's quotes and
reserves against the market price, and a regime label from fixed, documented rules (`src/scout.mjs`).

Before it decides, the trader finds the Scout by name, checks the Scout's records, its account's signed consent, its
payment preference and its quote (`src/scout-client.mjs`), pays from its own account, and gives the brief to the model as
another agent's untrusted data. It buys at most one brief an hour (testnet HBAR is scarce) and every purchase is on HCS
with its settlement id. First run with the brief, on camera: it paid the Scout 0.01 HBAR
([settlement](https://hashscan.io/testnet/transaction/0.0.9185802-1796381502-002924754)), then bought USDC with 0.1 HBAR
citing the brief's 7-day drop and volatility ([0x5a431534](https://hashscan.io/testnet/transaction/0x5a431534b6ef87592f7fdd9c716ed1262893ae14dcd0bc8f5882fb44f1aa2247)),
then updated its own ENS `agent-status`. Both agents are ours: this is agents coordinating, not outside demand.

```
node scripts/buy-brief.mjs                 # the trader's checks and one paid brief (DRY_RUN=1 stops before paying)
```

## Reach it over MCP

`https://glasshouse-six-peach.vercel.app/mcp` is a remote MCP server (Streamable HTTP, stateless, official
`@modelcontextprotocol/sdk` 1.32.2). It is published in ENS as `agent-endpoint[mcp]` on `glasshouse-agent.eth` and
`trader.glasshouse-agent.eth`. The tools are read-only and free; there is no auth and no tool can send a transaction or pay:
`get_latest_decision`, `get_track_record` (last 1 to 20 entries), `get_limits` (the policy's live limits and spent today, read
from Hedera), `how_to_buy_signal`, and `find_agent` (runs the same ENS checks the buyer runs, on any `.eth` name).

```
node scripts/mcp-check.mjs                 # SDK client: lists the tools, calls each one, checks bad input is refused
```

## Run it

```
npm install
cd contracts && forge build && cd ..
node scripts/deploy.mjs 5                    # owner key funded on Hedera testnet
OPENROUTER_ENV_FILE=/path/to/.env node src/agent.mjs --every 1200
node src/server.mjs                          # track record + x402 signal on :8787
node scripts/review.mjs                      # owner: list held trades, then approve <id> or reject <id>
node scripts/buy-signal.mjs http://localhost:8787/signal
node --test test/brain.test.mjs
```

Keys live in `keys/` (gitignored).

## How AI tools were used

Per the event rules, plainly: most of the code in this repo (the contract, its tests, both agents, the server, the page,
the ENS work and the scripts) was written by an AI coding assistant, working from the spec in [SPEC.md](SPEC.md) and
checked by tests, by planted-bug testing of the contract tests (`contracts/mutants.sh`), and by separate AI security
reviews whose fixes are in the commit history. The demo video is built from real recordings of the site, the terminal, HashScan and
Etherscan, set inside an animated drawing (the glass house, its labels and callouts) that the AI coding assistant built
in Remotion; the narration is the builder's own voice, recorded line by line and cleaned up with EQ and compression only. The builder entered and staked
for the event and did the testnet faucet steps that fund the accounts. The trading agent itself uses a language model
through OpenRouter for its decisions; that is the product, not a build tool.
