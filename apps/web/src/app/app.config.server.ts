import type { ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import { buildSeoRoutes, selectSeoTools } from './core/seo/seo.routes';
import { serverRoutes } from './app.routes.server';

/**
 * Build-time-only configuration of the prerender app (`pages` build configuration). Deliberately NOT merged
 * with `appConfig`: no app initializers, service worker, command sources or shell. The browser keeps
 * bootstrapping the full app from `main.ts`, with no hydration, and replaces the prerendered DOM.
 */
export const serverConfig: ApplicationConfig = {
  providers: [provideServerRendering(withRoutes(serverRoutes)), provideRouter(buildSeoRoutes(selectSeoTools(TOOL_METADATA)))],
};
