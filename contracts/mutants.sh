#!/usr/bin/env bash
# Planted-bug check: each line below breaks one rule of GlassPolicy on purpose. The test suite must fail for every one
# (the mutant is "caught"). The original source is restored after each run, and on exit even if interrupted.
#   cd contracts && bash mutants.sh
set -u
cd "$(dirname "$0")"
FORGE="${FORGE:-$HOME/.foundry/bin/forge}"
SRC=src/GlassPolicy.sol
BAK="$(mktemp)"
cp "$SRC" "$BAK"
trap 'cp "$BAK" "$SRC"; rm -f "$BAK"' EXIT

mutants=(
  "daily cap never checked|s/if (spent + value > limits.dailyCap) return RULE_DAILY_CAP;/if (false) return RULE_DAILY_CAP;/"
  "per-trade cap never checked|s/if (value > limits.maxTrade) return RULE_MAX_TRADE;/if (false) return RULE_MAX_TRADE;/"
  "large trades never held for the owner|s/if (amountIn > limits.approvalAbove) return _hold/if (false) return _hold/"
  "pause ignored for buys|s/uint8 rule = paused ? RULE_PAUSED :/uint8 rule = false ? RULE_PAUSED :/"
  "a rejected trade keeps its reserved budget|s/if (q.day == day) spent -= q.value;//"
  "anyone may act as the agent|s/modifier onlyAgent() { if (msg.sender != agent) revert NotAgent(); _; }/modifier onlyAgent() { _; }/"
)

caught=0
for m in "${mutants[@]}"; do
  name="${m%%|*}"; expr="${m#*|}"
  cp "$BAK" "$SRC"
  sed -i.tmp "$expr" "$SRC" && rm -f "$SRC.tmp"
  if cmp -s "$BAK" "$SRC"; then echo "NOT APPLIED  $name (pattern not found)"; continue; fi
  if "$FORGE" test >/dev/null 2>&1; then echo "MISSED       $name (tests still pass)"; else echo "caught       $name"; caught=$((caught + 1)); fi
done
echo "$caught of ${#mutants[@]} planted bugs caught"
