// Reading the agent's HCS log back from the mirror node. A message over 1024 bytes is split by the SDK into chunks that
// share an initial transaction id; each chunk alone is not valid JSON, so chunks are joined before parsing.

const groupKey = (m) => {
  const t = m.chunk_info?.initial_transaction_id;
  return t ? `${t.account_id}@${t.transaction_valid_start}#${t.nonce ?? 0}` : `seq:${m.sequence_number}`;
};

/**
 * Joins chunked messages and parses each complete one. Input and output are newest first.
 * Each entry: { seq: first chunk's sequence number, at: consensus time of its last chunk, body: the parsed object }.
 * Messages with chunks still missing, and anything that is not a JSON object, are left out.
 */
export function assembleMessages(messages) {
  const groups = new Map();
  for (const m of messages) {
    const k = groupKey(m);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const out = [];
  for (const chunks of groups.values()) {
    const total = chunks[0].chunk_info?.total ?? 1;
    const byNumber = new Map(chunks.map((c) => [c.chunk_info?.number ?? 1, c]));
    if (byNumber.size !== total) continue;
    const ordered = [...Array(total)].map((_, i) => byNumber.get(i + 1));
    if (ordered.some((c) => !c)) continue;
    let body = null;
    try { body = JSON.parse(Buffer.concat(ordered.map((c) => Buffer.from(c.message, "base64"))).toString("utf8")); } catch { /* not ours */ }
    if (!body || typeof body !== "object" || Array.isArray(body)) continue;
    out.push({ seq: ordered[0].sequence_number, at: ordered[total - 1].consensus_timestamp, body });
  }
  return out.sort((a, b) => b.seq - a.seq);
}

/** Every page of a topic's messages from the mirror node, newest first, up to maxPages pages of 100. */
export async function fetchTopicMessages(mirror, topic, maxPages = 10) {
  const all = [];
  let url = `${mirror}/topics/${topic}/messages?order=desc&limit=100`;
  for (let page = 0; url && page < maxPages; page++) {
    const j = await (await fetch(url)).json();
    all.push(...(j.messages ?? []));
    url = j.links?.next ? new URL(j.links.next, mirror).toString() : null;
  }
  return all;
}
