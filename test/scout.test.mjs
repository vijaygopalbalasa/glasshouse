import { test } from "node:test";
import assert from "node:assert/strict";
import { regime, gapPct, pctChange, changeOver, realizedVol } from "../src/scout.mjs";

const H = 3_600_000;
const series = (vals, t0 = 0) => vals.map((v, i) => [t0 + i * H, v]);

test("gap math: percent of the market price", () => {
  assert.equal(gapPct(2.5, 0.05), 4900);
  assert.equal(gapPct(0.05, 0.05), 0);
  assert.ok(Math.abs(gapPct(0.045, 0.05) - -10) < 1e-9);
  assert.equal(gapPct(1, 0), null);
  assert.equal(pctChange(100, 110), 10);
  assert.equal(pctChange(0, 5), null);
});

test("changeOver picks the sample nearest the horizon and refuses when history is short", () => {
  const p = series([100, 101, 102, 103, 104]);
  assert.ok(Math.abs(changeOver(p, 1) - pctChange(103, 104)) < 1e-9);
  assert.ok(Math.abs(changeOver(p, 4) - 4) < 1e-9);
  assert.equal(changeOver(p, 48), null);
  assert.equal(changeOver([[0, 1]], 1), null);
});

test("realized volatility: a flat series has zero, a swinging one is large and annualizes by sqrt(8760)", () => {
  assert.equal(realizedVol(series([1, 1, 1, 1, 1])).hourlyStdPct, 0);
  const v = realizedVol(series([1, 1.1, 1, 1.1, 1, 1.1]));
  assert.ok(v.hourlyStdPct > 5);
  assert.ok(Math.abs(v.annualizedPct / v.hourlyStdPct - Math.sqrt(8760)) < 1e-6);
  assert.equal(realizedVol(series([1, 2])).annualizedPct, null);
});

test("regime rules: trend, volatility and pool-off-market boundaries", () => {
  const base = { change24hPct: 0, change7dPct: 0, annualizedVolPct: 10, poolGapPct: [0, 0] };
  assert.equal(regime(base).label, "sideways trend, low vol");
  assert.equal(regime({ ...base, change24hPct: -2, change7dPct: -1 }).trend, "down");
  assert.equal(regime({ ...base, change24hPct: -1.99, change7dPct: -1 }).trend, "sideways");
  assert.equal(regime({ ...base, change24hPct: -5, change7dPct: 3 }).trend, "sideways"); // 24h down but week up: not a down trend
  assert.equal(regime({ ...base, change24hPct: 2, change7dPct: 0 }).trend, "up");
  assert.equal(regime({ ...base, annualizedVolPct: 100 }).volatility, "high");
  assert.equal(regime({ ...base, annualizedVolPct: 99.9 }).volatility, "medium");
  assert.equal(regime({ ...base, annualizedVolPct: 49.9 }).volatility, "low");
  assert.equal(regime({ ...base, poolGapPct: [9.9, -9.9] }).poolOffMarket, false);
  assert.equal(regime({ ...base, poolGapPct: [0, -10] }).poolOffMarket, true);
  assert.equal(regime({ ...base, change24hPct: -3, change7dPct: -3, annualizedVolPct: 120, poolGapPct: [4900, -98] }).label, "down trend, high vol (pool off market)");
});
