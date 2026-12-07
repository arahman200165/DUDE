/**
 * The closed list of platforms "Archive original" may run `yt-dlp` against (32-SS3, Milestone 897, PD-191). A host matches when it IS one of these names or a subdomain of one
 * (`music.youtube.com`, `old.reddit.com`); `youtube.com.evil.example`, `evilyoutube.com` and `notyoutu.be` do not. Adding a platform is a code change and a decision, never a setting,
 * because every entry is a site whose pages `yt-dlp` will fetch and parse on the owner's behalf. The list checks the entry host only: `yt-dlp` follows redirects and fetches its own
 * media hosts, which is why it runs with no cookies, a scrubbed environment and a job directory (the sandbox rules of `archive-runner.ts`).
 */
export const ARCHIVE_HOSTS: readonly string[] = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'instagram.com', 'x.com', 'twitter.com', 'facebook.com', 'fb.watch',
  'reddit.com', 'twitch.tv', 'dailymotion.com', 'bilibili.com',
];

/** The platforms whose player challenge needs a JavaScript runtime (YouTube; the spike's real downloads failed without one, PD-191). */
export const JS_RUNTIME_HOSTS: readonly string[] = ['youtube.com', 'youtu.be'];

const matches = (hostname: string, names: readonly string[]): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return names.some((name) => host === name || host.endsWith(`.${name}`));
};

/** Exact host or subdomain of an archive platform. */
export const hostAllowed = (hostname: string): boolean => matches(hostname, ARCHIVE_HOSTS);

export const hostNeedsJsRuntime = (hostname: string): boolean => matches(hostname, JS_RUNTIME_HOSTS);
