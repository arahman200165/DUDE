import { CAPTURE_URL_MAX_LENGTH } from './limits.js';

/**
 * The bookmark URL normalizer (32-SS3, Milestone 894, PD-185). Pure and deterministic: the same page reached through different tracking parameters, a fragment, a default port or a
 * different letter case of the host gives one string, which is the dedupe key of a bookmark (`bookmarks.normalized_url`). It needs a WHATWG `URL` (Node, browsers, Electron); it
 * does not resolve short links (the Hub's fetcher does that, Milestone 896, and normalizes the final URL again).
 *
 * What it does, in order:
 * - accepts only `http:` and `https:` and refuses anything else (`null`), including a string that is not a URL and one longer than `CAPTURE_URL_MAX_LENGTH`;
 * - lowercases the scheme and host, drops a default port, a trailing dot of the host, the fragment and any user name and password (a credential never becomes a dedupe key or
 *   a stored normalized URL);
 * - gives an empty path as `/` and keeps every other path byte as the `URL` parser wrote it (a trailing slash is significant, `www.` is not removed);
 * - drops the tracking parameters (`TRACKING_PARAM_NAMES` and `TRACKING_PARAM_PREFIXES`, matched case-insensitively) and sorts the rest by decoded name. The sort is STABLE: repeated
 *   names keep their original order, and each remaining pair keeps its original bytes, so `a=1+2` and `a=1%202` stay different.
 *
 * The lists are closed on purpose. A parameter that CAN change what a page shows (`ref`, `v`, `page`, `q`, `id`, `feature`) is never dropped.
 */

/** Exact names of tracking parameters (lowercase). */
export const TRACKING_PARAM_NAMES: readonly string[] = [
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid', 'twclid', 'ttclid', 'li_fat_id', 'rdt_cid', 'epik',
  'igsh', 'igshid', 'si', 'ref_src', 'ref_url', 's_cid', 'cmpid',
  'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'hsctatracking', 'mkt_tok', 'vero_id', 'vero_conv', 'oly_enc_id', 'oly_anon_id', '_ga', '_gl', 'trk', 'trkcampaign',
];

/** Prefixes of tracking parameter families (lowercase): `utm_source`, `mc_cid`, Piwik's `pk_campaign`, HubSpot's `hsa_acc`. */
export const TRACKING_PARAM_PREFIXES: readonly string[] = ['utm_', 'mc_', 'pk_', 'hsa_'];

export function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return TRACKING_PARAM_NAMES.includes(lower) || TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Hosts that only redirect to another page. The Hub's fetcher resolves a bookmark on one of these through the SSRF-safe fetch and keeps the final URL (PD-185, Milestone 896);
 * this list is the shared constant. A subdomain of a listed host does not match.
 */
export const SHORT_LINK_HOSTS: readonly string[] = [
  'bit.ly', 't.co', 'tinyurl.com', 'goo.gl', 'ow.ly', 'buff.ly', 'is.gd', 'rb.gy', 'cutt.ly', 'lnkd.in', 'fb.me', 'wp.me', 't.ly', 'shorturl.at', 'trib.al', 'dlvr.it',
  'pin.it', 'spoti.fi', 'redd.it', 'amzn.to', 'a.co', 'youtu.be', 'g.co', 'maps.app.goo.gl',
];

export function isShortLinkHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return SHORT_LINK_HOSTS.includes(lower);
}

function decodedName(segment: string): string {
  const eq = segment.indexOf('=');
  const raw = (eq === -1 ? segment : segment.slice(0, eq)).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizedQuery(search: string): string {
  if (search.length <= 1) return '';
  const kept: Array<{ name: string; segment: string; index: number }> = [];
  search.slice(1).split('&').forEach((segment, index) => {
    if (segment.length === 0) return;
    const name = decodedName(segment);
    if (name.length > 0 && isTrackingParam(name)) return;
    kept.push({ name, segment, index });
  });
  kept.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.index - b.index));
  return kept.length === 0 ? '' : `?${kept.map((entry) => entry.segment).join('&')}`;
}

/** The normalized form of an http(s) URL (see the file comment), or `null` when the input is not one. */
export function normalizeUrl(input: string): string | null {
  const text = input.trim();
  if (text.length === 0 || text.length > CAPTURE_URL_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  let hostname = url.hostname;
  while (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (hostname.length === 0) return null;
  const host = url.port === '' ? hostname : `${hostname}:${url.port}`;
  const path = url.pathname === '' ? '/' : url.pathname;
  const normalized = `${url.protocol}//${host}${path}${normalizedQuery(url.search)}`;
  return normalized.length > CAPTURE_URL_MAX_LENGTH ? null : normalized;
}

/** The hostname of an http(s) URL, lowercase, or `null`. */
export function hostOfUrl(input: string): string | null {
  const text = input.trim();
  if (text.length === 0 || text.length > CAPTURE_URL_MAX_LENGTH) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.replace(/\.+$/, '');
    return host.length === 0 ? null : host;
  } catch {
    return null;
  }
}

/**
 * The URL when `text` is nothing but one http(s) URL (a link pasted or shared as plain text), else `null`. Surrounding whitespace is ignored; any other word, or a second
 * line, makes it ordinary text.
 */
export function soleUrlOf(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return null;
  return normalizeUrl(trimmed) === null ? null : trimmed;
}
