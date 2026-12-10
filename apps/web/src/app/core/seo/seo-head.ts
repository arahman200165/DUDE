import { CATEGORY_METADATA, type ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CANONICAL_TRAILING_SLASH, SEO_ORIGIN } from './seo-scope.generated';

/**
 * Pure head data and JSON-LD builders for the public pages (Phase 32-DX D2, PD-207). Portable on purpose: no Angular import and no import of the large
 * generated page data, so the browser app (which applies the head on client navigations) and the server-only prerender app share it.
 * No ratings, reviews or other unverifiable claims are ever emitted (PD-207).
 */

export const SEO_SITE_NAME = 'DUDE-DevTools';
export const SEO_OG_IMAGE = `${SEO_ORIGIN}/og-image.png`;
export const SEO_LOGO = `${SEO_ORIGIN}/icons/icon-512x512.png`;
export const SEO_RELEASES_URL = 'https://github.com/arahman200165/DUDE-DevTools/releases/latest';
/** Route data key carrying a page's `SeoHeadData`; `SeoTitleStrategy` applies it. */
export const SEO_HEAD_DATA_KEY = 'seoHead';

/** Everything `SeoHeadService` writes into the document head for one page. */
export interface SeoHeadData {
  /** The full `<title>` (and `og:title`). */
  readonly title: string;
  readonly description: string;
  /** The page's site path (`/`, `/tools/json`, ...); `null` means the page is not public: `noindex`, and no canonical or `og:url`. */
  readonly path: string | null;
  /** A JSON-LD document; omitted leaves whatever JSON-LD the document already carries for the same URL (see `SeoHeadService`). */
  readonly jsonLd?: SeoJsonLd;
}

export type SeoJsonLd = Readonly<Record<string, unknown>>;

/** The absolute canonical URL of a site path (`/tools/json` becomes `https://dudetools.top/tools/json/`). */
export function seoUrl(sitePath: string): string {
  const clean = sitePath === '/' ? '' : sitePath.replace(/\/+$/, '');
  return `${SEO_ORIGIN}${clean}${SEO_CANONICAL_TRAILING_SLASH || clean === '' ? '/' : ''}`;
}

export function pageTitle(title: string): string {
  return `${title} — ${SEO_SITE_NAME}`;
}

const graph = (...nodes: (Record<string, unknown> | null)[]): SeoJsonLd => ({
  '@context': 'https://schema.org',
  '@graph': nodes.filter((node) => node !== null),
});

function breadcrumbs(items: readonly { name: string; path: string }[]): Record<string, unknown> {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({ '@type': 'ListItem', position: index + 1, name: item.name, item: seoUrl(item.path) })),
  };
}

function itemList(items: readonly { name: string; path: string }[]): Record<string, unknown> {
  return {
    '@type': 'ItemList',
    numberOfItems: items.length,
    itemListElement: items.map((item, index) => ({ '@type': 'ListItem', position: index + 1, name: item.name, url: seoUrl(item.path) })),
  };
}

const FREE_OFFER = { '@type': 'Offer', price: '0', priceCurrency: 'USD' } as const;

export const LANDING_TITLE = `${SEO_SITE_NAME} — your everyday developer toolbox`;
export const LANDING_DESCRIPTION = 'Your everyday developer toolbox. Hundreds of tools. One workspace. Your data stays yours.';

export function landingHead(): SeoHeadData {
  return {
    title: LANDING_TITLE,
    description: LANDING_DESCRIPTION,
    path: '/',
    jsonLd: graph(
      { '@type': 'WebSite', '@id': `${seoUrl('/')}#website`, name: SEO_SITE_NAME, url: seoUrl('/'), description: LANDING_DESCRIPTION },
      { '@type': 'Organization', '@id': `${seoUrl('/')}#organization`, name: SEO_SITE_NAME, url: seoUrl('/'), logo: SEO_LOGO },
    ),
  };
}

/** What a tool page needs; both `SeoToolPageData` (server) and the registry's `ToolMetadata` (browser) satisfy it. */
export interface SeoToolHeadInput {
  readonly route: string;
  readonly title: string;
  readonly description: string;
  readonly category: ToolCategory;
  /** The page's H1; the `<title>` uses it when present. */
  readonly headline?: string;
  /** Hand-written entries only; `FAQPage` is emitted only when there is at least one. */
  readonly faq?: readonly { readonly q: string; readonly a: string }[];
}

export function toolHead(tool: SeoToolHeadInput): SeoHeadData {
  const category = CATEGORY_METADATA[tool.category];
  const faq = tool.faq ?? [];
  return {
    title: pageTitle(tool.headline ?? tool.title),
    description: tool.description,
    path: tool.route,
    jsonLd: graph(
      {
        '@type': 'SoftwareApplication',
        name: tool.title,
        url: seoUrl(tool.route),
        description: tool.description,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Any (web browser); Windows',
        offers: FREE_OFFER,
      },
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Tools', path: '/tools' },
        { name: category.label, path: `/tools/category/${tool.category}` },
        { name: tool.title, path: tool.route },
      ]),
      faq.length > 0
        ? {
            '@type': 'FAQPage',
            mainEntity: faq.map((entry) => ({ '@type': 'Question', name: entry.q, acceptedAnswer: { '@type': 'Answer', text: entry.a } })),
          }
        : null,
    ),
  };
}

export interface SeoCategoryHeadInput {
  readonly id: ToolCategory;
  readonly route: string;
  readonly description: string;
}

export function categoryHead(category: SeoCategoryHeadInput, tools: readonly { route: string; title: string }[]): SeoHeadData {
  const label = CATEGORY_METADATA[category.id].label;
  const name = `${label} tools`;
  return {
    title: pageTitle(name),
    description: category.description,
    path: category.route,
    jsonLd: graph(
      { '@type': 'CollectionPage', name, url: seoUrl(category.route), description: category.description },
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Tools', path: '/tools' },
        { name, path: category.route },
      ]),
      itemList(tools.map((tool) => ({ name: tool.title, path: tool.route }))),
    ),
  };
}

export const BROWSE_TITLE = 'All developer tools';
export const BROWSE_DESCRIPTION = 'Browse every tool by category: data, text, encoding, security, date and time, web, developer and documents. All run locally in your browser.';

export function browseHead(categories: readonly { id: ToolCategory; route: string }[]): SeoHeadData {
  return {
    title: pageTitle(BROWSE_TITLE),
    description: BROWSE_DESCRIPTION,
    path: '/tools',
    jsonLd: graph(
      { '@type': 'CollectionPage', name: BROWSE_TITLE, url: seoUrl('/tools'), description: BROWSE_DESCRIPTION },
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Tools', path: '/tools' },
      ]),
      itemList(categories.map((category) => ({ name: `${CATEGORY_METADATA[category.id].label} tools`, path: category.route }))),
    ),
  };
}

export const DESKTOP_TITLE = `${SEO_SITE_NAME} for Windows`;
export const DESKTOP_DESCRIPTION =
  'Download DUDE-DevTools for Windows: every web tool plus desktop-only tools for ports, processes, files and system diagnostics. Free, local and unsigned (SmartScreen steps included).';

export function desktopHead(): SeoHeadData {
  return {
    title: pageTitle('Download for Windows'),
    description: DESKTOP_DESCRIPTION,
    path: '/desktop',
    jsonLd: graph(
      {
        '@type': 'SoftwareApplication',
        name: DESKTOP_TITLE,
        url: seoUrl('/desktop'),
        description: DESKTOP_DESCRIPTION,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Windows',
        downloadUrl: SEO_RELEASES_URL,
        offers: FREE_OFFER,
      },
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Download for Windows', path: '/desktop' },
      ]),
    ),
  };
}

/** A page that is part of the app, not the public website: `noindex`, no canonical, no JSON-LD. */
export function privateHead(section: string): SeoHeadData {
  return { title: `${section} — ${SEO_SITE_NAME}`, description: 'DUDE-DevTools: your everyday developer toolbox.', path: null };
}
