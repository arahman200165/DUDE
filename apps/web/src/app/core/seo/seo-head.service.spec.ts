import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { landingHead, privateHead, toolHead, type SeoHeadData } from './seo-head';
import { SEO_JSONLD_ID, SeoHeadService } from './seo-head.service';

const tool = (route: string, description = 'Format it.'): SeoHeadData => toolHead({ route, title: route, description, category: 'data' });

describe('SeoHeadService', () => {
  let doc: Document;
  let service: SeoHeadService;

  beforeEach(() => {
    doc = TestBed.inject(DOCUMENT);
    doc.head.querySelectorAll('link[rel="canonical"], #seo-jsonld, meta[name="robots"]').forEach((el) => el.remove());
    service = TestBed.inject(SeoHeadService);
  });

  afterEach(() => {
    doc.head.querySelectorAll('link[rel="canonical"], #seo-jsonld, meta[name="robots"]').forEach((el) => el.remove());
  });

  const canonicals = (): Element[] => Array.from(doc.head.querySelectorAll('link[rel="canonical"]'));
  const robots = (): Element | null => doc.head.querySelector('meta[name="robots"]');

  it('updates in place: one canonical, one JSON-LD element and the latest title', () => {
    service.apply(landingHead());
    service.apply(tool('/tools/json'));
    expect(canonicals()).toHaveLength(1);
    expect(canonicals()[0].getAttribute('href')).toBe('https://dudetools.top/tools/json/');
    expect(doc.querySelectorAll(`#${SEO_JSONLD_ID}`)).toHaveLength(1);
    expect(doc.title).toBe(tool('/tools/json').title);
    expect(doc.head.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe('https://dudetools.top/tools/json/');
  });

  it('collapses duplicate canonical links', () => {
    for (const href of ['https://x.test/a', 'https://x.test/b']) {
      const link = doc.createElement('link');
      link.setAttribute('rel', 'canonical');
      link.setAttribute('href', href);
      doc.head.appendChild(link);
    }
    service.apply(landingHead());
    expect(canonicals()).toHaveLength(1);
  });

  it('a non-public head removes the canonical and og:url and sets noindex; a public head removes the noindex again', () => {
    service.apply(landingHead());
    service.apply(privateHead('Settings'));
    expect(canonicals()).toHaveLength(0);
    expect(doc.head.querySelector('meta[property="og:url"]')).toBeNull();
    expect(robots()?.getAttribute('content')).toBe('noindex');
    service.apply(landingHead());
    expect(robots()).toBeNull();
    expect(canonicals()).toHaveLength(1);
  });

  it('drops JSON-LD of another page when the new head has none, keeps it for the same URL', () => {
    service.apply(landingHead());
    service.apply({ title: 'T', description: 'D', path: '/' });
    expect(doc.getElementById(SEO_JSONLD_ID)).not.toBeNull();
    service.apply({ title: 'T', description: 'D', path: '/tools' });
    expect(doc.getElementById(SEO_JSONLD_ID)).toBeNull();
  });

  it('escapes "<" in the JSON-LD so it cannot close the script element', () => {
    service.apply(tool('/tools/x', 'evil </script><b>'));
    const script = doc.getElementById(SEO_JSONLD_ID);
    expect(script?.textContent).not.toContain('</script>');
    expect(script?.textContent).not.toContain('<');
    expect(JSON.parse(script?.textContent ?? '{}')['@graph']).toBeDefined();
    expect(script?.textContent).toContain('\\u003c/script>');
  });
});
