// Network constants for Hedera testnet and the build's own files. Keys are read from keys/ (gitignored), never printed.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineChain } from "viem";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const RPC = process.env.HEDERA_RPC ?? "https://testnet.hashio.io/api";
export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
export const hederaTestnet = defineChain({
  id: 296, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

// SaucerSwap V1 on testnet (test-api.saucerswap.finance, mirror node): router 0.0.19264, WHBAR 0.0.15058, USDC 0.0.5449
// (pool 0.0.2661044 holds about 3.2M USDC against 128k HBAR).
export const ROUTER = "0x0000000000000000000000000000000000004b40";
export const WHBAR = "0x0000000000000000000000000000000000003ad2";
export const USDC = { id: "0.0.5449", evm: "0x0000000000000000000000000000000000001549", decimals: 6 };
export const HBAR = 100_000_000n; // tinybar
export const WEIBAR = 10n ** 10n; // the JSON-RPC relay counts value in weibar: 1 tinybar = 1e10 weibar

export const key = (name) => readFileSync(`${ROOT}keys/${name}.key`, "utf8").trim();
export const deployment = () => {
  for (const f of [`${ROOT}out/deploy.json`, `${ROOT}deployments/testnet.json`]) if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  return null;
};
export const policyAbi = () => JSON.parse(readFileSync(`${ROOT}src/abi.json`, "utf8"));

/** The Hedera account id (0.0.x) behind an EVM address, from the mirror node; null until the account exists. */
export async function accountIdOf(evm) {
  const r = await fetch(`${MIRROR}/accounts/${evm}`);
  if (!r.ok) return null;
  return (await r.json()).account ?? null;
}

/** OpenRouter key: from OPENROUTER_API_KEY, or only that line of the file named in OPENROUTER_ENV_FILE. Never printed. */
export function openRouterKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const file = process.env.OPENROUTER_ENV_FILE;
  if (!file) throw new Error("set OPENROUTER_API_KEY or OPENROUTER_ENV_FILE");
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("OPENROUTER_API_KEY="));
  if (!line) throw new Error("OPENROUTER_API_KEY not in that file");
  return line.slice(19).trim().replace(/^["']|["']$/g, "");
}
