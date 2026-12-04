import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleMessages } from "../src/hcs.mjs";

// Mirror-node shaped messages, newest first, as /topics/{id}/messages?order=desc returns them.
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const txId = (start) => ({ account_id: "0.0.7", nonce: 0, scheduled: false, transaction_valid_start: start });
const msg = (seq, at, text, number = 1, total = 1, start = `s${seq}`) =>
  ({ sequence_number: seq, consensus_timestamp: at, message: b64(text), chunk_info: { initial_transaction_id: txId(start), number, total } });

test("a message the SDK split into chunks is joined back into one entry", () => {
  const body = JSON.stringify({ decided: { action: "buy_usdc", reason: "x".repeat(1500) } });
  const [a, b] = [body.slice(0, 1024), body.slice(1024)];
  const out = assembleMessages([msg(44, "1.2", b, 2, 2, "t1"), msg(43, "1.1", a, 1, 2, "t1"), msg(42, "1.0", '{"decided":{"action":"hold"}}')]);
  assert.equal(out.length, 2);
  assert.equal(out[0].seq, 43); // the first chunk's sequence number, which is the one HashScan links
  assert.equal(out[0].at, "1.2"); // complete when its last chunk reached consensus
  assert.equal(out[0].body.decided.action, "buy_usdc");
  assert.equal(out[0].body.decided.reason.length, 1500);
  assert.equal(out[1].seq, 42);
});

test("a message whose chunks are not all present yet is left out, never parsed half-way", () => {
  const out = assembleMessages([msg(45, "2.0", '{"decided":', 1, 2, "t2"), msg(42, "1.0", '{"decided":{"action":"hold"}}')]);
  assert.deepEqual(out.map((e) => e.seq), [42]);
});

test("messages that are not JSON objects from the agent are skipped", () => {
  const out = assembleMessages([msg(3, "0.3", "hello"), msg(2, "0.2", "[1,2]"), msg(1, "0.1", '{"decided":{"action":"hold"}}')]);
  assert.deepEqual(out.map((e) => e.seq), [1]);
});

test("old single messages without chunk_info still read", () => {
  const out = assembleMessages([{ sequence_number: 1, consensus_timestamp: "0.1", message: b64('{"decided":{"action":"hold"}}') }]);
  assert.equal(out[0].body.decided.action, "hold");
});
