/**
 * TikTok short links (32-SS3, Milestone 916, PD-197 importer 7). A shared TikTok address is often a short link that only redirects to the video page: `vm.tiktok.com/<code>`, `vt.tiktok.com/<code>` and
 * `tiktok.com/t/<code>` (also under `www.`). The importer counts them at parse time (nothing is fetched then) and the throttled `import.resolve-links` job resolves them after the commit
 * (`import-short-links.ts`). `https://www.tiktokv.com/share/video/<id>/` and `tiktok.com/@user/video/<id>` are already the page and are not short links.
 */
export const TIKTOK_IMPORT_KIND = 'tiktok';

const SHORT_HOSTS: ReadonlySet<string> = new Set(['vm.tiktok.com', 'vt.tiktok.com']);
const MAIN_HOSTS: ReadonlySet<string> = new Set(['tiktok.com', 'www.tiktok.com']);

/** Whether an http(s) address is a TikTok short link. */
export function isTikTokShortLink(input: string): boolean {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (SHORT_HOSTS.has(host)) return url.pathname.length > 1;
  return MAIN_HOSTS.has(host) && /^\/t\/[^/]+/.test(url.pathname);
}
