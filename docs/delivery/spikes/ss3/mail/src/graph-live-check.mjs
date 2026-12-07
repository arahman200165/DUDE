#!/usr/bin/env node
// Owner-run live probe of the Graph reads SS3 needs. Reads ONLY, prints status codes and counts, never bodies, never the token.
//   GRAPH_TOKEN=<access token> node src/graph-live-check.mjs [--label personal|work] [--scopes-note "Notes.Read Mail.Read Chat.Read"]
// GRAPH_TOKEN comes from the owner's own sign-in (Graph Explorer "Access token" tab, or the Azure app registration flow in RESULTS.md).
// The token is read from the environment only and is never written anywhere. GRAPH_BASE overrides the endpoint (tests use a fake server).
import { parseArgs } from 'node:util';
import { createGraphClient, GraphError } from './graph-client.ts';

export async function runChecks(client) {
  const rows = [];
  const step = async (name, fn) => { try { rows.push({ check: name, result: 'PASS', detail: await fn() }); } catch (e) { rows.push({ check: name, result: 'FAIL', detail: e instanceof GraphError ? `HTTP ${e.status} ${e.code}` : String(e.message) }); } };
  await step('GET /me (token works)', async () => { const me = await client.json('/me?$select=userPrincipalName'); return me.userPrincipalName?.includes('#EXT#') ? 'guest' : 'ok'; });
  let nbs = [];
  await step('OneNote: list notebooks', async () => { nbs = await client.listNotebooks(); return `${nbs.length} notebooks`; });
  await step('OneNote: sections + pages of first notebook', async () => {
    if (!nbs[0]) return 'skipped (no notebook)';
    const sections = await client.listSections(nbs[0].id); if (!sections[0]) return '0 sections';
    const pages = await client.listPages(sections[0].id); return `${sections.length} sections, ${pages.length} pages in the first`;
  });
  await step('OneNote: page content HTML (+ resource count)', async () => {
    if (!nbs[0]) return 'skipped'; const s = await client.listSections(nbs[0].id); const p = s[0] && (await client.listPages(s[0].id))[0]; if (!p) return 'skipped (no page)';
    const html = await client.getPageHtml(p.id); const { extractOneNoteResources } = await import('./graph-client.ts'); return `${html.length} chars, ${extractOneNoteResources(html).length} resources`;
  });
  await step('Mail: inbox delta, first page only', async () => { const d = client.mailDeltaStart('inbox', { maxPageSize: 5 }); const res = await client.raw(d.path, { headers: d.headers }); if (!res.ok) throw new GraphError(res.status, (await res.json().catch(() => ({}))).error?.code ?? 'unknown', ''); const b = await res.json(); return `${b.value?.length ?? 0} items, ${b['@odata.deltaLink'] ? 'deltaLink' : 'nextLink'}`; });
  await step('Teams: GET /me/chats?$top=5', async () => { const res = await client.raw('/me/chats?$top=5'); if (!res.ok) throw new GraphError(res.status, (await res.json().catch(() => ({}))).error?.code ?? 'unknown', ''); return `${(await res.json()).value?.length ?? 0} chats`; });
  await step('Teams: self-chat 48:notes', async () => { const r = await client.getSelfChat(); if (r.state !== 'ok') throw new GraphError(r.status, r.code, ''); return `ok, chatType=${r.chat.chatType}`; });
  await step('Teams: self-chat messages (newest 5)', async () => { const res = await client.raw('/me/chats/48:notes/messages?$top=5'); if (!res.ok) throw new GraphError(res.status, (await res.json().catch(() => ({}))).error?.code ?? 'unknown', ''); return `${(await res.json()).value?.length ?? 0} messages`; });
  return rows;
}

if (process.argv[1]?.endsWith('graph-live-check.mjs')) {
  const { values: a } = parseArgs({ options: { label: { type: 'string', default: 'unlabelled' }, 'scopes-note': { type: 'string' } } });
  const token = process.env.GRAPH_TOKEN ?? (console.error('GRAPH_TOKEN env required'), process.exit(2));
  const client = createGraphClient({ getToken: async () => token, baseUrl: process.env.GRAPH_BASE ?? 'https://graph.microsoft.com/v1.0' });
  console.log(`account label: ${a.label}${a['scopes-note'] ? `  (scopes: ${a['scopes-note']})` : ''}`);
  console.table(await runChecks(client));
}
