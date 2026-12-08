/**
 * The "Capture from browser" bookmarklet (32-SS3, Milestone 899 part B; PD-189). A `javascript:` bookmark that opens THIS Hub's own `/savesphere/capture` page in a small popup with the page's
 * address, title and selection as `?url=&title=&text=`. The popup is the Hub's own page under the owner's session, so the snippet carries no token or secret and the page it runs on never
 * calls the Hub (no CORS). The only variable in the snippet is the Hub's origin, which must be a bare http(s) origin of safe characters (so it cannot close the string literal). Limits keep the
 * whole address well under a server's request-line limit even when every character of the selection is encoded as a three-byte sequence; a long address drops its query and fragment.
 * No `%` appears in the code (a browser percent-decodes a `javascript:` URL before running it), and the popup is opened `noopener,noreferrer` so the visited page gets no handle on it.
 */
export const BOOKMARKLET_LIMITS = {
  /** An address longer than this is replaced by its origin and path. */
  url: 2000,
  title: 200,
  /** The selection is shortened until its percent-encoded form is at most this many characters. */
  encodedText: 4000,
  /** A selection is never read past this many characters. */
  textRead: 20_000,
} as const;

export const CAPTURE_PAGE_PATH = '/savesphere/capture';
export const BOOKMARKLET_WINDOW_NAME = 'savesphere-capture';

/** A bare `http` or `https` origin (scheme, host, optional port; no path, query, fragment or userinfo) made of characters that cannot end a quoted JavaScript string. Null when it is anything else. */
export function bookmarkletOrigin(origin: string): string | null {
  if (!/^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(origin) || origin.length > 255) return null;
  try {
    const url = new URL(origin);
    return url.origin === origin ? origin : null;
  } catch {
    return null;
  }
}

/** The snippet's code, without the `javascript:` prefix. Null for an origin it will not embed. */
export function bookmarkletSource(origin: string): string | null {
  const safe = bookmarkletOrigin(origin);
  if (safe === null) return null;
  const { url, title, encodedText, textRead } = BOOKMARKLET_LIMITS;
  return [
    '(function(){',
    'var w=window,d=document,',
    'q=function(v){try{return encodeURIComponent(v)}catch(x){return \'\'}},',
    'c=function(v,n){v=String(v).slice(0,n);var k=v.charCodeAt(v.length-1);return k>=55296&&k<56320?v.slice(0,-1):v},',
    "u=w.location.href,s='';",
    'try{s=String(w.getSelection())}catch(x){}',
    `if(u.length>${url})u=w.location.origin+w.location.pathname;`,
    `s=c(s,${textRead});`,
    `while(q(s).length>${encodedText})s=c(s,s.length-Math.max(1,s.length>>3));`,
    `w.open('${safe}${CAPTURE_PAGE_PATH}?popup=1&url='+q(u)+'&title='+q(c(d.title,${title}))+'&text='+q(s),`,
    `'${BOOKMARKLET_WINDOW_NAME}','popup=yes,width=520,height=640,noopener,noreferrer')`,
    '})();',
  ].join('');
}

/** The full `javascript:` URL for a bookmark. Null for an origin it will not embed. */
export function bookmarkletHref(origin: string): string | null {
  const source = bookmarkletSource(origin);
  return source === null ? null : `javascript:${source}`;
}
