import { RenderMode, type ServerRoute } from '@angular/ssr';

/** Every route of the SEO route table is prerendered; client-only routes fall back to `index.csr.html`. */
export const serverRoutes: ServerRoute[] = [{ path: '**', renderMode: RenderMode.Prerender }];
