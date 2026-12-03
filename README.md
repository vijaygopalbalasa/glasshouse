# Glasshouse

An AI trading agent on Hedera that you can audit. It trades its owner's HBAR inside limits a contract enforces, writes
every decision with its reason to a public Hedera Consensus Service topic, and sells its signal to other agents over x402.

Built from scratch at ETHGlobal Agentic Markets (Dec 3 to 6, 2026).

## What it does

1. Every cycle the agent reads the live HBAR price (1h and 24h change) and recent crypto headlines.
2. A language model decides: buy USDC, sell USDC back to HBAR, or hold, with a one or two sentence reason. The answer is
   validated; anything malformed becomes a hold. Headlines are passed as untrusted data and cannot instruct the agent.
3. The trade goes to the agent's **GlassPolicy** contract, the only thing its key can call. The contract executes it on
   SaucerSwap, holds it for the owner if it is large, or refuses it, and emits a `Decision` with the rule that decided.
4. The agent writes what it saw, what it decided, why, and what the chain did to its HCS topic.
5. Other agents pay 0.05 HBAR over x402 for the latest signal. The payment lands in the agent's own Hedera account.

## The rules it cannot break (GlassPolicy)

- At most N HBAR per trade and M HBAR per UTC day (held trades reserve the budget).
- Only tokens on the owner's allowlist.
- Trades above a threshold wait for the owner to approve or reject them.
- The owner can pause it. Selling back to HBAR always passes, so it is never trapped in a position.
- The agent cannot withdraw, change its limits or approve its own trades.

Tests: `cd contracts && forge test` (11 tests including a fuzz of the daily cap; 6 of 6 planted bugs caught).

## Run it

```
npm install
cd contracts && forge build && cd ..
node scripts/deploy.mjs 5                    # owner key funded on Hedera testnet
OPENROUTER_ENV_FILE=/path/to/.env node src/agent.mjs --every 300
node src/server.mjs                          # track record + x402 signal on :8787
node scripts/buy-signal.mjs http://localhost:8787/signal
node --test test/
```

Keys live in `keys/` (gitignored). Testnet only.

## How AI tools were used

Per the event rules: the code was written with an AI coding assistant directing and reviewing each step, from a spec and
plan the builder set (the limits model, what the agent may and may not do, the decision log format). The agent itself
uses a language model through OpenRouter for its trading decisions.
