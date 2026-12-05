// The facilitator handshake (its list of supported payment kinds) can fail on the first try: on Vercel a frozen instance
// woke with that request already "timed out", and the first paid request after a quiet spell answered 502. These tests
// run the real server against a fake facilitator whose first answer fails, and expect the very first paid request to get
// its 402 quote anyway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

const SUPPORTED = {
  kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.9185802" } }],
  extensions: [],
  signers: { "hedera:*": ["0.0.9185802"] },
};

// mode "500": the first /supported answers HTTP 500. mode "hang": the first /supported never answers (the client's
// own timeout fires, the error the deployed site logged). Every later /supported answers normally.
function fakeFacilitator(mode) {
  let calls = 0;
  const srv = createServer((req, res) => {
    if (!req.url.endsWith("/supported")) { res.writeHead(404); return res.end(); }
    calls++;
    if (calls === 1 && mode === "500") { res.writeHead(500); return res.end("cold start"); }
    if (calls === 1 && mode === "hang") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(SUPPORTED));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ srv, url: `http://127.0.0.1:${srv.address().port}`, calls: () => calls })));
}

async function firstPaidRequest(mode) {
  const fac = await fakeFacilitator(mode);
  process.env.X402_FACILITATOR = fac.url;
  process.env.X402_FACILITATOR_TIMEOUT_MS = "300";
  const { default: app } = await import(`../src/server.mjs?case=${mode}`);
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${http.address().port}/signal`);
    return { status: res.status, quote: res.headers.get("payment-required"), calls: fac.calls() };
  } finally {
    http.closeAllConnections?.(); http.close(); fac.srv.closeAllConnections?.(); fac.srv.close();
  }
}

test("the first paid request still gets its 402 quote when the facilitator's first answer is an error", async () => {
  const r = await firstPaidRequest("500");
  assert.equal(r.status, 402, `first request answered HTTP ${r.status}`);
  assert.ok(r.quote, "the 402 carries a payment-required header");
  const accepts = JSON.parse(Buffer.from(r.quote, "base64").toString()).accepts[0];
  assert.equal(accepts.network, "hedera:testnet");
  assert.ok(r.calls >= 2, "the handshake was tried again");
});

test("the first paid request still gets its 402 quote when the facilitator's first request times out", async () => {
  const r = await firstPaidRequest("hang");
  assert.equal(r.status, 402, `first request answered HTTP ${r.status}`);
  assert.ok(r.quote, "the 402 carries a payment-required header");
});
