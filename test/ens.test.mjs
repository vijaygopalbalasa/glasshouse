import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signConsent, encodeProof, verifyConsent, consentTypedData, parsePaymentPreference, interopChainId, encodeAccounts, decodeAccounts } from "../src/ensip28.mjs";

const name = "glasshouse-agent.eth";
const agent = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const now = 1_800_000_000;
const exp = now + 365 * 24 * 3600;

const proofFor = async (signer, p = {}) => {
  const params = { name, accountChainId: 296, expiresAt: exp, ...p };
  return encodeProof(params.expiresAt, await signConsent(signer, params));
};
const check = (account, proof, extra = {}) => verifyConsent({ name, accountChainId: 296, account, proof, now, ...extra });

test("a valid proof signed by the listed account passes", async () => {
  const r = await check(agent.address, await proofFor(agent));
  assert.equal(r.ok, true);
  assert.equal(r.expiresAt, exp);
});

test("a proof signed by another key fails", async () => {
  const r = await check(agent.address, await proofFor(other, {}));
  assert.equal(r.ok, false);
  assert.match(r.reason, /signed by 0x[0-9a-fA-F]{40}, a key that does not control the listed account/);
});

test("an expired proof fails", async () => {
  const r = await verifyConsent({ name, accountChainId: 296, account: agent.address, proof: await proofFor(agent), now: exp });
  assert.equal(r.ok, false);
  assert.match(r.reason, /expired/);
});

test("a proof for a different account fails (struct is rebuilt from the listed account)", async () => {
  const proofOfOther = await proofFor(other);
  const r = await check(agent.address, proofOfOther);
  assert.equal(r.ok, false);
});

test("a proof copied to another name fails", async () => {
  const r = await verifyConsent({ name: "someone-else.eth", accountChainId: 296, account: agent.address, proof: await proofFor(agent), now });
  assert.equal(r.ok, false);
});

test("a proof for another chain id or a tampered expiry fails", async () => {
  assert.equal((await check(agent.address, await proofFor(agent, { accountChainId: 1 }))).ok, false);
  const good = await proofFor(agent);
  const sig = (await signConsent(agent, { name, accountChainId: 296, expiresAt: exp }));
  assert.equal((await check(agent.address, encodeProof(exp + 1, sig))).ok, false);
  assert.equal((await check(agent.address, good)).ok, true);
});

test("missing, empty, zero-expiry and too-long proofs fail", async () => {
  assert.equal((await check(agent.address, "0x")).ok, false);
  assert.equal((await check(agent.address, encodeProof(exp, "0x"))).ok, false);
  assert.equal((await check(agent.address, encodeProof(0, "0x1234"))).ok, false);
  const far = now + 3 * 365 * 24 * 3600;
  assert.equal((await check(agent.address, await proofFor(agent, { expiresAt: far }))).ok, false);
});

test("a different ENS chain domain fails", async () => {
  const sig = await agent.signTypedData(consentTypedData({ name, ensChainId: 1, accountChainId: 296, account: agent.address, expiresAt: exp }));
  assert.equal((await check(agent.address, encodeProof(exp, sig))).ok, false);
});

test("an account with code is checked through ERC-1271, not ecrecover", async () => {
  const proof = await proofFor(agent);
  const yes = await check(agent.address, proof, { hasCode: async () => true, verify1271: async () => true });
  assert.equal(yes.ok, true);
  assert.equal(yes.method, "erc1271");
  const no = await check(agent.address, proof, { hasCode: async () => true, verify1271: async () => false });
  assert.equal(no.ok, false);
});

test("accounts listing and payment preference codecs", () => {
  assert.deepEqual(decodeAccounts(encodeAccounts([agent.address, other.address])), [agent.address, other.address]);
  assert.deepEqual(decodeAccounts("0x"), []);
  assert.equal(interopChainId(296), "0x0001000002012800");
  assert.deepEqual(parsePaymentPreference("0x0001000002012800"), ["0x0001000002012800"]);
  assert.equal(parsePaymentPreference("0x00010000020128"), null);
});
