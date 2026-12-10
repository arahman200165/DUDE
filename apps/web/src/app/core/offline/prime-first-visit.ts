/** Gives the stock worker the chunks fetched before it took control of the first page. */
export function primeFirstVisit(): void {
  if (typeof window === 'undefined') return;
  const worker = window.navigator.serviceWorker;
  if (!worker || worker.controller) return;

  worker.addEventListener('controllerchange', () => {
    const base = new URL(window.document.baseURI);
    const chunks = new Set<string>();
    for (const { name } of window.performance.getEntriesByType('resource')) {
      const url = new URL(name, base);
      if (url.origin === base.origin && url.pathname.startsWith(base.pathname) && /^chunk-[^/]+\.js$/.test(url.pathname.slice(base.pathname.length))) {
        chunks.add(url.href);
      }
    }

    // This fetch waits for the worker to initialize its prefetched app group. The chunks
    // then pass through the same lazy asset group as they would on a second navigation.
    void window.fetch(new URL('index.csr.html', base)).then(async (shell) => {
      if (!shell.ok) return;
      await shell.arrayBuffer();
      await Promise.all([...chunks].map(async (url) => {
        const response = await window.fetch(url);
        if (!response.ok) throw new Error('Could not cache the first visit');
        await response.arrayBuffer();
      }));
      window.performance.mark('dude-first-visit-cached');
    }).catch(() => {});
  }, { once: true });
}
