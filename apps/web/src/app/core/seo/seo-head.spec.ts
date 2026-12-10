import { SEO_CATEGORIES } from './seo-scope.generated';
import { browseHead, categoryHead, desktopHead, landingHead, privateHead, seoUrl, toolHead, type SeoHeadData, type SeoToolHeadInput } from './seo-head';

const tool: SeoToolHeadInput = { route: '/tools/json', title: 'JSON Formatter', description: 'Format JSON.', category: 'data' };

type Node = Record<string, unknown>;
const nodes = (head: SeoHeadData): Node[] => (head.jsonLd?.['@graph'] ?? []) as Node[];
const types = (head: SeoHeadData): unknown[] => nodes(head).map((node) => node['@type']);

describe('seoUrl', () => {
  it('builds canonical URLs with a trailing slash', () => {
    expect(seoUrl('/')).toBe('https://dudetools.top/');
    expect(seoUrl('/tools/json')).toBe('https://dudetools.top/tools/json/');
    expect(seoUrl('/tools/json/')).toBe('https://dudetools.top/tools/json/');
  });
});

describe('toolHead', () => {
  it('emits a free SoftwareApplication and a 4-step breadcrumb', () => {
    const head = toolHead(tool);
    expect(head.path).toBe('/tools/json');
    const app = nodes(head).find((node) => node['@type'] === 'SoftwareApplication');
    expect(app?.['offers']).toMatchObject({ price: '0' });
    const crumbs = nodes(head).find((node) => node['@type'] === 'BreadcrumbList');
    expect(crumbs?.['itemListElement']).toHaveLength(4);
  });

  it('emits FAQPage only when there are FAQ entries', () => {
    expect(types(toolHead(tool))).not.toContain('FAQPage');
    expect(types(toolHead({ ...tool, faq: [] }))).not.toContain('FAQPage');
    expect(types(toolHead({ ...tool, faq: [{ q: 'Why?', a: 'Because.' }] }))).toContain('FAQPage');
  });
});

describe('all builders', () => {
  const heads: Record<string, SeoHeadData> = {
    landing: landingHead(),
    tool: toolHead({ ...tool, faq: [{ q: 'Why?', a: 'Because.' }] }),
    category: categoryHead(SEO_CATEGORIES[0], [{ route: '/tools/json', title: 'JSON Formatter' }]),
    browse: browseHead(SEO_CATEGORIES),
    desktop: desktopHead(),
  };

  it('never emit ratings or reviews (PD-207)', () => {
    for (const [name, head] of Object.entries(heads)) {
      const json = JSON.stringify(head);
      expect(json, name).not.toContain('aggregateRating');
      expect(json, name).not.toContain('"review');
    }
  });

  it('have a canonical path and JSON-LD', () => {
    for (const [name, head] of Object.entries(heads)) {
      expect(head.path, name).not.toBeNull();
      expect(head.jsonLd, name).toBeDefined();
    }
  });
});

describe('privateHead and landingHead', () => {
  it('privateHead has no path and no JSON-LD', () => {
    const head = privateHead('Settings');
    expect(head.path).toBeNull();
    expect(head.jsonLd).toBeUndefined();
  });

  it('landingHead title has no replacement character', () => {
    expect(landingHead().title).not.toContain('\uFFFD');
  });
});
