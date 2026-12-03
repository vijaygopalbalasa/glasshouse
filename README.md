# Glasshouse

An AI trading agent on Hedera that you can audit before you trust it. It trades its owner's HBAR inside limits a contract
enforces, writes every decision with its reason to a public Hedera Consensus Service topic, and sells its latest signal
over x402 to anyone who finds it by its ENS name.

Built from scratch at ETHGlobal Agentic Markets (Dec 3 to 6, 2026). Testnet only.

- Track record (live): https://glasshouse-six-peach.vercel.app
- Policy contract: [0.0.11718023](https://hashscan.io/testnet/contract/0x1988c9c4038c4ae31383074fc666127e1750a1b4) (Hedera testnet)
- Decision log: HCS topic [0.0.11718025](https://hashscan.io/testnet/topic/0.0.11718025)
- Agent account: [0.0.11718009](https://hashscan.io/testnet/account/0.0.11718009)
- ENS name: `glasshouse-agent.eth` on Sepolia (ENSv2)

## What it does

1. Every cycle the agent reads the live HBAR price (1h and 24h change) and recent crypto headlines.
2. A language model decides: buy USDC, sell USDC back to HBAR, or hold, with a one or two sentence reason. The answer is
   validated; anything malformed becomes a hold. Headlines are passed as untrusted data and cannot instruct the agent.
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
- The owner can pause it. Selling back to HBAR always passes, so it is never trapped in a position.
- The agent cannot withdraw the owner's funds, change its limits or approve its own trades.

Live limits: 1 HBAR per trade, 3 HBAR per UTC day, owner approval above 0.6 HBAR.

Tests: `cd contracts && forge test` (11 tests including a fuzz of the daily cap; 6 of 6 planted bugs caught).

## What has happened on testnet so far

All of it is on the page and on HashScan. Plainly:

- The model has only ever decided to hold so far (it explains why each cycle).
- A compromised-agent test (decision injected, labelled as such on HCS) tried 5 HBAR: refused on chain, over the per-trade cap.
- A compromised-agent test of 0.3 HBAR: executed on SaucerSwap.
- A compromised-agent test of 0.8 HBAR: held for the owner.
- Signal buyers so far are our own test buyer key, not outside users.
- The testnet SaucerSwap pool does not track the market price (about 2.5 USDC per HBAR against a real price near 0.05),
  so no profit figure here means anything.

## Find it by name, pay it, read the signal

`glasshouse-agent.eth` carries ENSIP-26 style agent records: `agent-context`, `agent-endpoint[x402]`, `agent-payment[x402]`
and `network.hedera.account`. The buyer script knows only the name:

```
node scripts/buy-signal.mjs glasshouse-agent.eth
```

It resolves the endpoint and the Hedera account through the Sepolia Universal Resolver, and the payment scheme is wrapped
so it signs nothing unless the network is `hedera:testnet`, the payee is the account the name vouches for, and the price is
at most 0.05 HBAR.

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

Per the event rules, plainly: most of the code in this repo (the contract, its tests, the agent, the server, the page and
the scripts) was written by an AI coding assistant, working from the spec in [SPEC.md](SPEC.md) and checked by tests, by
mutation testing of the contract tests, and by separate AI security reviews whose fixes are in the commit history. The
builder set up and funded the testnet accounts, ran the demo, and narrated the video. The agent itself uses a language model
through OpenRouter for its trading decisions; that is the product, not a build tool.
