import type { ApplicationConfig } from '@angular/core';
import { TitleStrategy, provideRouter } from '@angular/router';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import { selectPopularTools } from './core/seo/landing/landing-categories';
import { buildSeoRoutes, defaultSeoSiteData } from './core/seo/seo-site.routes';
import { SeoTitleStrategy } from './core/seo/seo-title.strategy';
import { serverRoutes } from './app.routes.server';

/**
 * Build-time-only configuration of the prerender app (`pages` build configuration). Deliberately NOT merged
 * with `appConfig`: no app initializers, service worker, command sources or shell. The browser keeps
 * bootstrapping the full app from `main.ts`, with no hydration, and replaces the prerendered DOM.
 * The route table is the whole public site (PD-208); `SeoTitleStrategy` writes each page's head from its route data.
 */
export const serverConfig: ApplicationConfig = {
  providers: [
    provideServerRendering(withRoutes(serverRoutes)),
    provideRouter(buildSeoRoutes(defaultSeoSiteData(selectPopularTools(TOOL_METADATA)))),
    { provide: TitleStrategy, useClass: SeoTitleStrategy },
  ],
};
