// Glasshouse track record: everything comes from /api/track (the mirror node: the agent's HCS log, the policy contract's
// Decision events and payments to the agent). Rendering uses textContent only.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const link = (href, text) => { const a = el("a", null, text); a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; return a; };
const HASHSCAN = "https://hashscan.io/testnet";
const ACTION = { buy_usdc: "Buy USDC", sell_usdc: "Sell USDC for HBAR", hold: "Hold" }; // what the agent decided; the chain's verdict is shown beside it
const hbar = (t) => (Number(t) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 4 });
const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
const verdictClass = (v = "") => (v.startsWith("refused") ? "refused" : v.startsWith("held for") ? "held" : "");

function render(t) {
  const d = t.deployment;
  const entries = t.log.map((e) => ({ ...e.body, seq: e.seq }));
  const latest = entries[0];
  if (latest) {
    $("live-time").textContent = ago(latest.t);
    $("live-action").textContent = `${ACTION[latest.decided.action] ?? latest.decided.action}${latest.decided.amountHbar ? `, ${latest.decided.amountHbar} HBAR` : ""}`;
    $("live-why").textContent = `"${latest.decided.reason}"`;
    const c = $("live-chain"); c.replaceChildren(`Chain: ${latest.chain?.verdict ?? "no trade"}${latest.chain?.rule ? ` (${latest.chain.rule})` : ""}. `);
    if (latest.chain?.tx) c.append(link(`${HASHSCAN}/transaction/${latest.chain.tx}`, "Transaction"), " ");
    c.append(link(`${HASHSCAN}/topic/${d.topic}`, `HCS #${latest.seq}`));
  }
  $("n-decisions").textContent = String(t.logTotal ?? entries.length);
  $("n-executed").textContent = String(t.decisions.filter((x) => x.verdict === 1 || x.owner === "approved").length);
  $("n-refused").textContent = String(t.decisions.filter((x) => x.verdict === 3 || x.verdict === 2).length);
  // The owner's answer to each held trade, by decision id.
  const answer = new Map(t.decisions.filter((x) => x.owner).map((x) => [x.id, x]));
  const ownerLine = (e) => {
    if (!e.chain?.verdict?.startsWith("held for") || e.chain.id == null) return null;
    const a = answer.get(e.chain.id);
    if (!a) return el("span", "f-owner waiting", "Waiting for the owner to approve or reject it.");
    const s = el("span", `f-owner ${a.owner}`, a.owner === "approved" ? `The owner approved it: bought ${(Number(a.amountOut) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 })} USDC. ` : "The owner rejected it; its budget was released. ");
    s.append(link(`${HASHSCAN}/transaction/${a.tx}`, "owner's transaction"));
    return s;
  };
  $("n-earned").textContent = hbar(t.earnings.reduce((a, e) => a + Number(e.tinybar), 0));
  const fromTest = t.earnings.filter((e) => e.testBuyer).reduce((a, e) => a + Number(e.tinybar), 0);
  $("earned-note").textContent = fromTest ? `HBAR paid for its signal, ${hbar(fromTest)} of it by our own test buyer` : "HBAR paid for its signal";

  const feed = $("feed");
  if (entries.length) feed.replaceChildren(...entries.map((e) => {
    const li = el("li");
    // Who decided: the model, or a compromised-agent test injected on purpose (logged as such on HCS).
    const injected = String(e.decided.model ?? "").startsWith("compromised-agent test");
    const act = el("span", "f-act", `${ACTION[e.decided.action] ?? e.decided.action}${e.decided.amountHbar ? `, ${e.decided.amountHbar} HBAR` : ""} at $${Number(e.saw.priceUsd).toFixed(4)}`);
    act.append(el("span", `f-who${injected ? " injected" : ""}`, injected ? "injected test" : "the model's decision"));
    li.append(el("span", "f-time", new Date(e.t).toLocaleString()), act,
      el("span", `f-verdict ${verdictClass(e.chain?.verdict)}`, e.chain?.verdict ?? ""), el("span", "f-why", e.decided.reason));
    const o = ownerLine(e);
    if (o) li.append(o);
    const links = el("span", "f-links");
    if (e.chain?.tx) links.append(link(`${HASHSCAN}/transaction/${e.chain.tx}`, "transaction"));
    links.append(link(`${HASHSCAN}/topic/${d.topic}/message/${e.seq}`, `HCS message #${e.seq}`));
    if (e.chain?.rule) links.append(el("span", null, `rule: ${e.chain.rule}`));
    li.append(links);
    return li;
  }));

  const l = d.limits;
  const box = (k, v) => { const div = el("div"); div.append(el("dt", null, k), el("dd", null, v)); return div; };
  $("limits").replaceChildren(box("Largest trade", `${hbar(l.maxTrade)} HBAR`), box("Per UTC day", `${hbar(l.dailyCap)} HBAR`), box("Owner approves above", `${hbar(l.approvalAbove)} HBAR`));
  $("links").replaceChildren(link(`${HASHSCAN}/contract/${d.policy}`, "Policy contract"), link(`${HASHSCAN}/account/${d.agent.id}`, `Agent account ${d.agent.id}`), link(`${HASHSCAN}/topic/${d.topic}`, `Decision log ${d.topic}`));
  $("buy-code").textContent = `curl -i ${location.origin}/signal\n# HTTP 402 with the price: 0.05 HBAR to ${d.agent.id} on hedera:testnet.\n# Or start from the name: node scripts/buy-signal.mjs glasshouse-agent.eth`;
}

async function load() {
  try { render(await (await fetch("/api/track")).json()); }
  catch (e) { $("live-action").textContent = "Could not read the track record just now."; }
}
load();
setInterval(load, 30_000);
