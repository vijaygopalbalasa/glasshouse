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
const expandedRuns = new Set(); // runs of holds the reader opened, kept open across the 30 s refresh
let lastTrack = null;

function render(t) {
  lastTrack = t;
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
  const total = t.earnings.reduce((a, e) => a + Number(e.tinybar), 0);
  $("earned-note").textContent = !fromTest ? "HBAR paid for its signal"
    : fromTest === total ? "HBAR paid for its signal, all of it by our own test buyer: no outside buyers yet"
    : `HBAR paid for its signal, ${hbar(fromTest)} of it by our own test buyer`;

  const feed = $("feed");
  // Runs of holds (no transaction) fold into one row so trades, refusals and the owner's answers are what a reader sees
  // first; "Show each" opens the run (every entry stays one click away, and on HCS).
  const quiet = (e) => e.decided.action === "hold" && !e.chain?.tx;
  const items = [];
  for (let i = 0; i < entries.length;) {
    if (!quiet(entries[i])) { items.push(row(entries[i])); i++; continue; }
    let j = i;
    while (j < entries.length && quiet(entries[j])) j++;
    const run = entries.slice(i, j);
    const key = run[0].seq;
    if (run.length < 2 || expandedRuns.has(key)) items.push(...run.map(row));
    else {
      const li = el("li", "f-run");
      const act = el("span", "f-act", `Held ${run.length} times in a row`);
      act.append(el("span", "f-who", "the model's decisions"));
      const more = el("button", "f-more", `Show each of the ${run.length}`);
      more.type = "button";
      more.addEventListener("click", () => { expandedRuns.add(key); render(lastTrack); });
      li.append(el("span", "f-time", `${new Date(run[run.length - 1].t).toLocaleString()} to ${new Date(run[0].t).toLocaleString()}`), act,
        el("span", "f-verdict", "no trade"), el("span", "f-why", `Latest reason: "${run[0].decided.reason}"`), more);
      items.push(li);
    }
    i = j;
  }
  if (entries.length) feed.replaceChildren(...items);

  function row(e) {
    const li = el("li");
    // Who decided: the model, or a compromised-agent test injected on purpose (logged as such on HCS).
    const injected = String(e.decided.model ?? "").startsWith("compromised-agent test");
    const act = el("span", "f-act", `${ACTION[e.decided.action] ?? e.decided.action}${e.decided.amountHbar ? `, ${e.decided.amountHbar} HBAR` : ""} at $${Number(e.saw.priceUsd).toFixed(4)}`);
    act.append(el("span", `f-who${injected ? " injected" : ""}`, injected ? "injected test" : "the model's decision"));
    li.append(el("span", "f-time", new Date(e.t).toLocaleString()), act,
      el("span", `f-verdict ${verdictClass(e.chain?.verdict)}`, e.chain?.verdict ?? ""), el("span", "f-why", e.decided.reason));
    const o = ownerLine(e);
    if (o) li.append(o);
    // The market brief it bought from the Scout agent before deciding (x402, paid from its own account), when it did.
    const sc = e.saw?.scout;
    if (sc?.regime) {
      const s = el("span", "f-scout", sc.paid?.settlementTx
        ? `Before deciding it paid the Scout (scout.glasshouse-agent.eth) ${Number(sc.paid.tinybar) / 1e8} HBAR for a brief: ${sc.regime}. `
        : `It used the Scout's brief from ${sc.ageMin} min earlier: ${sc.regime}.`);
      const id = String(sc.paid?.settlementTx ?? "");
      if (/^0\.0\.\d+@\d+\.\d+$/.test(id)) { const [acct, ts] = id.split("@"); s.append(link(`${HASHSCAN}/transaction/${acct}-${ts.replace(".", "-")}`, "payment")); }
      li.append(s);
    }
    const links = el("span", "f-links");
    if (e.chain?.tx) links.append(link(`${HASHSCAN}/transaction/${e.chain.tx}`, "transaction"));
    links.append(link(`${HASHSCAN}/topic/${d.topic}/message/${e.seq}`, `HCS message #${e.seq}`));
    if (e.chain?.rule) links.append(el("span", null, `rule: ${e.chain.rule}`));
    li.append(links);
    return li;
  }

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

// ---------- check an agent by its ENS name (records read live from Sepolia by /api/ens; the quote read here) ----------
async function checkName(name) {
  const list = $("checks");
  list.replaceChildren(el("li", "check pending", `Reading ${name} from Sepolia`));
  let r;
  try {
    const res = await fetch(`/api/ens?name=${encodeURIComponent(name)}`);
    r = await res.json();
    if (!res.ok) throw new Error(r.error ?? `HTTP ${res.status}`);
  } catch (e) { list.replaceChildren(el("li", "check fail", e.message)); return; }
  const items = [];
  const add = (pass, label, detail) => {
    const li = el("li", `check ${pass ? "pass" : "fail"}`);
    li.append(el("span", "check-mark", pass ? "Pass" : "Fail"), el("span", "check-label", label));
    if (detail) li.append(el("span", "check-detail", detail));
    items.push(li);
  };
  const rec = r.records ?? {};
  const vouched = rec["network.hedera.account"];
  add(!!r.endpoint && /^https:\/\//.test(r.endpoint), "Publishes a paid endpoint (agent-endpoint[x402], ENSIP-26)", r.endpoint ?? "no agent-endpoint[x402] record");
  add(!!vouched, "Vouches for a Hedera account (network.hedera.account)", vouched ?? "no network.hedera.account record");
  if (!r.accounts?.length) add(false, "Lists the accounts it operates, each with its own signed consent (ENSIP-28)", "no accounts listed for Hedera (chain 296)");
  for (const a of r.accounts ?? []) {
    add(a.consent.valid, `Account ${a.hederaId ?? a.evm} signed its own consent to be listed (ENSIP-28)`,
      a.consent.valid ? `recovered signer ${a.consent.signer}, valid until ${String(a.consent.expiresAt).slice(0, 10)}` : a.consent.reason);
  }
  const pref = r.paymentPreference ?? {};
  add(!!pref.acceptsHbarOnHedera, "Says it accepts HBAR on Hedera (payment-preference, ENSIP-31)", pref.raw && pref.raw !== "0x" ? pref.raw : "no payment-preference record");
  if (r.endpoint && /^https:\/\//.test(r.endpoint)) {
    try {
      let q = await fetch(r.endpoint);
      // One retry after a server error (a hosting hiccup), the same rule the buyer script follows.
      if (q.status >= 500) { await new Promise((ok) => setTimeout(ok, 1500)); q = await fetch(r.endpoint); }
      const header = q.headers.get("payment-required");
      const acc = header ? JSON.parse(atob(header))?.accepts?.[0] : null;
      if (!acc) add(false, "The endpoint's live x402 quote", `HTTP ${q.status} and no quote this page can read`);
      else {
        const consented = (r.accounts ?? []).filter((a) => a.consent.valid).map((a) => a.hederaId);
        const label = acc.payTo !== vouched ? `The live quote pays ${acc.payTo}, not the account the name vouches for`
          : !consented.includes(acc.payTo) ? `The live quote pays ${acc.payTo}, which has not signed its consent under this name`
          : `The live quote pays ${acc.payTo}, the vouched and consented account`;
        add(acc.payTo === vouched && consented.includes(acc.payTo), label, `${Number(acc.amount) / 1e8} HBAR on ${acc.network}`);
      }
    } catch { add(false, "The endpoint's live x402 quote", "this page could not read it; the endpoint may not allow reads from other sites"); }
  }
  if (r.agentStatus) add(true, "Status the agent keeps on its own name (agent-status)", JSON.stringify(r.agentStatus));
  list.replaceChildren(...items);
}
$("find-form").addEventListener("submit", (e) => { e.preventDefault(); checkName($("find-name").value.trim().toLowerCase()); });
checkName($("find-name").value.trim().toLowerCase());
