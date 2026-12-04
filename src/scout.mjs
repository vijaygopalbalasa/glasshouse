// The Scout's market brief: deterministic data, no model call. Sources: CoinGecko market_chart (7 days, hourly) for the
// HBAR price and its history, the SaucerSwap V1 testnet router and pool (Hedera JSON-RPC) for the pool's quotes and reserves.
import { createPublicClient, http, parseAbi } from "viem";
import { hederaTestnet, ROUTER, WHBAR, USDC } from "./config.mjs";

/** The fixed rules behind the regime label. Change a number here and the label and the documented rules change together. */
export const RULES = {
  trend: { upIf: "change24hPct >= +2 and change7dPct >= 0", downIf: "change24hPct <= -2 and change7dPct <= 0", otherwise: "sideways" },
  volatility: { highIf: "annualizedPct >= 100", mediumIf: "annualizedPct >= 50", otherwise: "low" },
  poolGap: { offMarketIf: "abs(gapPct) >= 10 on either side of the pool quote vs the market price" },
  label: "<trend> trend, <volatility> vol; ' (pool off market)' is appended when the pool gap rule fires",
};

export function pctChange(from, to) { return from > 0 ? ((to - from) / from) * 100 : null; }

/** Gap of the pool's price from the market price, in percent of the market price: +50 means the pool pays 50% more. */
export function gapPct(poolPrice, marketPrice) { return marketPrice > 0 ? (poolPrice / marketPrice - 1) * 100 : null; }

/** % change from the sample closest to `hoursAgo` hours before the last one. prices = [[ms, usd], ...] ascending. */
export function changeOver(prices, hoursAgo) {
  if (prices.length < 2) return null;
  const [lastT, last] = prices.at(-1);
  const target = lastT - hoursAgo * 3_600_000;
  let best = prices[0];
  for (const p of prices) if (Math.abs(p[0] - target) < Math.abs(best[0] - target)) best = p;
  if (Math.abs(best[0] - target) > 3 * 3_600_000) return null; // history does not reach back that far
  return pctChange(best[1], last);
}

/** Realized volatility from consecutive samples: stdev of log returns, per hour and annualized (x sqrt(24*365)), in percent. */
export function realizedVol(prices) {
  const r = [];
  for (let i = 1; i < prices.length; i++) if (prices[i - 1][1] > 0 && prices[i][1] > 0) r.push(Math.log(prices[i][1] / prices[i - 1][1]));
  if (r.length < 2) return { samples: r.length, hourlyStdPct: null, annualizedPct: null };
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1));
  return { samples: r.length, hourlyStdPct: sd * 100, annualizedPct: sd * Math.sqrt(24 * 365) * 100 };
}

export function regime({ change24hPct, change7dPct, annualizedVolPct, poolGapPct }) {
  const trend = change24hPct >= 2 && change7dPct >= 0 ? "up" : change24hPct <= -2 && change7dPct <= 0 ? "down" : "sideways";
  const volatility = annualizedVolPct >= 100 ? "high" : annualizedVolPct >= 50 ? "medium" : "low";
  const poolOffMarket = poolGapPct.some((g) => g !== null && Math.abs(g) >= 10);
  return { label: `${trend} trend, ${volatility} vol${poolOffMarket ? " (pool off market)" : ""}`, trend, volatility, poolOffMarket };
}

const routerAbi = parseAbi(["function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])"]);
const pairAbi = parseAbi(["function getReserves() view returns (uint112, uint112, uint32)", "function token0() view returns (address)"]);
const POOL_ID = 2661044; // SaucerSwap V1 testnet WHBAR/USDC pair, 0.0.2661044
const POOL_EVM = `0x${POOL_ID.toString(16).padStart(40, "0")}`;
const hedera = createPublicClient({ chain: hederaTestnet, transport: http() });

let cache = { at: 0, brief: null };
/** The brief, cached for 60 s per instance (CoinGecko's free tier is rate limited). */
export async function buildBrief(scout, { now = Date.now() } = {}) {
  if (cache.brief && now - cache.at < 60_000) return cache.brief;
  const cg = await fetch("https://api.coingecko.com/api/v3/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=7");
  if (!cg.ok) throw new Error(`CoinGecko market_chart answered ${cg.status}`);
  const prices = (await cg.json()).prices;
  const priceUsd = prices.at(-1)[1];
  const vol = realizedVol(prices);

  const [outUsdc, outHbar, reserves, token0] = await Promise.all([
    hedera.readContract({ address: ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [100_000_000n, [WHBAR, USDC.evm]] }),
    hedera.readContract({ address: ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [10n ** BigInt(USDC.decimals), [USDC.evm, WHBAR]] }),
    hedera.readContract({ address: POOL_EVM, abi: pairAbi, functionName: "getReserves" }),
    hedera.readContract({ address: POOL_EVM, abi: pairAbi, functionName: "token0" }),
  ]);
  const usdcFor1Hbar = Number(outUsdc[1]) / 10 ** USDC.decimals;
  const hbarFor1Usdc = Number(outHbar[1]) / 1e8;
  const usdcIsToken0 = token0.toLowerCase() === USDC.evm.toLowerCase();
  const reserveUsdc = Number(usdcIsToken0 ? reserves[0] : reserves[1]) / 10 ** USDC.decimals;
  const reserveHbar = Number(usdcIsToken0 ? reserves[1] : reserves[0]) / 1e8;
  const gap = { sellHbarPct: gapPct(usdcFor1Hbar, priceUsd), buyHbarPct: gapPct(hbarFor1Usdc, 1 / priceUsd) };
  const change = { h1: changeOver(prices, 1), h24: changeOver(prices, 24), d7: changeOver(prices, 24 * 7 - 1) };
  const reg = regime({ change24hPct: change.h24, change7dPct: change.d7, annualizedVolPct: vol.annualizedPct, poolGapPct: [gap.sellHbarPct, gap.buyHbarPct] });

  const brief = {
    scout: scout?.id ?? null,
    at: new Date(now).toISOString(),
    market: { priceUsd, change1hPct: change.h1, change24hPct: change.h24, change7dPct: change.d7,
      volatility7d: { samples: vol.samples, hourlyStdPct: vol.hourlyStdPct, annualizedPct: vol.annualizedPct } },
    pool: { pair: `0.0.${POOL_ID}`, reserves: { usdc: reserveUsdc, hbar: reserveHbar }, impliedUsdcPerHbar: reserveUsdc / reserveHbar,
      quote: { usdcForOneHbar: usdcFor1Hbar, hbarForOneUsdc: hbarFor1Usdc }, gapPct: gap },
    regime: reg,
    rules: RULES,
    inputs: { priceAndHistory: "CoinGecko /coins/hedera-hashgraph/market_chart?vs_currency=usd&days=7 (hourly, 7 days)",
      poolQuotes: `SaucerSwap V1 router ${ROUTER} getAmountsOut (1 HBAR to USDC, 1 USDC to HBAR)`, reserves: `pair ${POOL_EVM} getReserves`,
      note: "deterministic: no model call; cached up to 60 s" },
  };
  cache = { at: now, brief };
  return brief;
}
