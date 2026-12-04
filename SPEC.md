# Glasshouse spec

The spec the build followed, kept in the repo and extended as parts landed (ENS discovery, owner review, the gas-aware mandate).

## Goal

An AI agent that trades on Hedera where a stranger can check, before trusting it, what it did, why, and what it was not
allowed to do. Partner fit: Hedera (DeFi action, HCS audit trail, x402, guardrails) and ENS (agent identity on ENSv2).

## Parts

1. **GlassPolicy contract** (Solidity, Hedera testnet). Holds the owner's HBAR and tokens.
   - Roles: owner (sets everything, approves, withdraws), agent (may only call `buy` and `sell`).
   - Limits in tinybar: `maxTrade`, `dailyCap` (UTC day), `approvalAbove`. Allowlist of tokens. Pause.
   - `buy`: refuse if paused, token not allowed, over `maxTrade`, or over the day's budget; hold for the owner if above
     `approvalAbove` (reserving the budget); else swap on SaucerSwap V1 with the caller's `minOut` and deadline.
   - `sell`: only needs the allowlist, never blocked by pause or caps, so the contract never stands between the agent
     and an exit to HBAR (the agent still pays the sell's gas).
   - Every call emits `Decision(id, agent, kind, token, amountIn, amountOut, verdict, rule, reasonHash)`; refusals do not
     revert, so they are on the record.
   - Owner: `approve(id, minOut)`, `reject(id)` (releases the reserved budget), `setLimits`, `setPaused`, `setAgent`,
     `allowToken`, `withdraw`, `associate` (HTS association through 0x167).
   - Tests: each rule, the order of checks, reserve and release, a fuzz that the daily cap is never exceeded, and planted
     bugs that the tests must catch.
2. **Agent** (Node). Each cycle: CoinGecko price and changes, CoinDesk headlines, treasury and limits from the contract.
   - Model prompt: the mandate (trade only when the edge beats the gas), the market price and changes, the pool's live
     quotes both ways, the gas a buy and a sell cost, headlines fenced as untrusted data, recent history. Answer is JSON
     `{action, amountHbar, reason}`; anything else becomes a hold.
   - Trades: `minOut` from the pool quote (97%); gas is the estimate plus 15% at the exact gas price.
   - Log: one JSON message per cycle to the agent's HCS topic: saw, decided (with the model name), chain result.
   - Test flags: `--say` (a message for the agent, the model may ignore it) and `--compromised "<action> <hbar>"` (skip
     the model; logged as a compromised-agent test, never as the model's decision).
3. **Server and page** (Express on Vercel). `/api/track` reads the HCS log, the contract's events and payments to the agent
   from the mirror node. `/signal` is behind x402 (0.05 HBAR to the agent's account, x402.org facilitator). The page shows
   the latest decision, the feed with HashScan and HCS links, the limits, and how to buy the signal. Earnings exclude the
   owner's own top-ups.
4. **ENS identity**. `glasshouse-agent.eth` on Sepolia ENSv2 with agent records (context, x402 endpoint, payment terms,
   Hedera account, policy, topic, owner).
5. **Buyer**. Given only the ENS name: resolve the endpoint and the vouched Hedera account, refuse non-https, and pay only
   if network, payee and price pass, checked inside the payment scheme itself.
6. **Owner review**. List held trades; approve at 97% of the current pool quote, or reject.

## Out of scope, said plainly

Mainnet, outside users, profit claims (the testnet pool does not track the market), and a market-price sanity check
against the pool (needed on mainnet).
