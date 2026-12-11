/**
 * The per-editor cache behind an `image` node's `resolveImageSrc` (Milestone 972; PD-223). One editor session owns one cache: a SHA-256 is fetched at most once (concurrent asks share
 * the one request), its bytes become one `blob:` object URL that every node showing that attachment reuses, at most `maxConcurrent` fetches run at once (a note with 80 pictures
 * does not open 80 connections), and `destroy()` revokes every URL and refuses further asks so a closed note leaks no memory. A failed fetch is not remembered: the next ask tries again.
 * Pure of Angular and of the browser: the fetch and the URL functions are given.
 */
export const IMAGE_FETCH_CONCURRENCY = 4;

export interface ImageUrlCacheOptions {
  readonly fetchBlob: (sha256: string) => Promise<Blob>;
  readonly createUrl: (blob: Blob) => string;
  readonly revokeUrl: (url: string) => void;
  readonly maxConcurrent?: number;
}

export class ImageUrlCache {
  private readonly fetchBlob: ImageUrlCacheOptions['fetchBlob'];
  private readonly createUrl: ImageUrlCacheOptions['createUrl'];
  private readonly revokeUrl: ImageUrlCacheOptions['revokeUrl'];
  private readonly limit: number;
  private readonly settled = new Map<string, Promise<string>>();
  private readonly urls = new Set<string>();
  private readonly queue: Array<() => void> = [];
  private running = 0;
  private destroyed = false;

  constructor(options: ImageUrlCacheOptions) {
    this.fetchBlob = options.fetchBlob;
    this.createUrl = options.createUrl;
    this.revokeUrl = options.revokeUrl;
    this.limit = Math.max(1, options.maxConcurrent ?? IMAGE_FETCH_CONCURRENCY);
  }

  /** The object URL for the attachment's bytes. Rejects after `destroy()` and when the fetch fails. */
  resolve(sha256: string): Promise<string> {
    if (this.destroyed) return Promise.reject(new Error('The editor was closed.'));
    const known = this.settled.get(sha256);
    if (known !== undefined) return known;
    const pending = this.schedule(sha256);
    this.settled.set(sha256, pending);
    pending.catch(() => {
      if (this.settled.get(sha256) === pending) this.settled.delete(sha256);
    });
    return pending;
  }

  /** How many object URLs are alive (for the lifecycle spec and diagnostics). */
  get urlCount(): number {
    return this.urls.size;
  }

  /** Fetches running now and waiting. */
  get load(): { readonly running: number; readonly queued: number } {
    return { running: this.running, queued: this.queue.length };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.queue.length = 0;
    for (const url of this.urls) this.revokeUrl(url);
    this.urls.clear();
    this.settled.clear();
  }

  private schedule(sha256: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const start = (): void => {
        if (this.destroyed) {
          reject(new Error('The editor was closed.'));
          return;
        }
        this.running++;
        this.fetchBlob(sha256).then(
          blob => {
            this.running--;
            this.next();
            // A note closed while the bytes were on their way never gets a URL.
            if (this.destroyed) return reject(new Error('The editor was closed.'));
            const url = this.createUrl(blob);
            this.urls.add(url);
            resolve(url);
          },
          (error: unknown) => {
            this.running--;
            this.next();
            reject(error instanceof Error ? error : new Error('The image could not be loaded.'));
          },
        );
      };
      if (this.running < this.limit) start();
      else this.queue.push(start);
    });
  }

  private next(): void {
    while (this.running < this.limit) {
      const start = this.queue.shift();
      if (start === undefined) return;
      start();
    }
  }
}
