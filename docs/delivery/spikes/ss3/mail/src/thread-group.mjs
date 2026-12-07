// Pure thread grouping for the mail pipeline (PD-192): union-find over Message-ID / In-Reply-To / References.
// Input messages are postal-mime-like: { messageId, inReplyTo, references, subject, date }.
// Rule order: (1) any shared message-id token links messages (so a reply with only In-Reply-To still joins);
// (2) a message with NO usable ids at all may join by normalized subject within `subjectWindowMs` (heuristic, flagged).

const ID_RE = /<[^<>\s]+>/g;
export const idsOf = (s) => (typeof s === 'string' ? (s.match(ID_RE) ?? []).map((x) => x.toLowerCase()) : []);
export const normalizeSubject = (s = '') => s.replace(/^\s*((re|fwd?|aw|sv|antw)\s*(\[\d+\])?\s*:\s*)+/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function groupThreads(messages, { subjectWindowMs = 14 * 24 * 3600 * 1000 } = {}) {
  const parent = new Map(); // id token -> parent token
  const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; } return r; };
  const union = (a, b) => { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };

  const keyed = messages.map((m, i) => {
    const own = idsOf(m.messageId);
    const rel = [...idsOf(m.references), ...idsOf(m.inReplyTo)];
    const all = [...new Set([...own, ...rel])];
    for (const id of all) if (!parent.has(id)) parent.set(id, id);
    for (let k = 1; k < all.length; k++) union(all[0], all[k]); // one message links everything it mentions
    return { m, i, all };
  });

  const groups = new Map(); // root -> {indexes, heuristic}
  const orphans = [];
  for (const k of keyed) {
    if (k.all.length === 0) { orphans.push(k); continue; }
    const root = find(k.all[0]);
    if (!groups.has(root)) groups.set(root, { indexes: [], heuristic: false });
    groups.get(root).indexes.push(k.i);
  }
  // heuristic: id-less messages join the nearest thread with the same normalized subject inside the window
  for (const o of orphans) {
    const subj = normalizeSubject(o.m.subject);
    const t = Date.parse(o.m.date ?? '') || 0;
    let hit = null;
    if (subj) for (const g of groups.values()) {
      if (g.indexes.some((j) => normalizeSubject(messages[j].subject) === subj && Math.abs((Date.parse(messages[j].date ?? '') || 0) - t) <= subjectWindowMs)) { hit = g; break; }
    }
    if (hit) { hit.indexes.push(o.i); hit.heuristic = true; } else groups.set(`orphan:${o.i}`, { indexes: [o.i], heuristic: false });
  }
  return [...groups.values()].map((g) => ({
    heuristic: g.heuristic,
    messageIds: g.indexes.sort((a, b) => (Date.parse(messages[a].date ?? '') || 0) - (Date.parse(messages[b].date ?? '') || 0) || a - b).map((i) => messages[i].messageId ?? `#${i}`),
  }));
}
