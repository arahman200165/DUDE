import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import { LandingPage } from './landing-page';
import { LANDING_POPULAR_TOOL_IDS, selectPopularTools } from './landing/landing-categories';
import { comparisonRows } from './landing/landing-comparison';
import { SEO_CATEGORIES } from './seo-scope.generated';

function render(): HTMLElement {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(LandingPage);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('LandingPage', () => {
  it('has exactly one H1 and the two calls to action', () => {
    const el = render();
    const h1s = el.querySelectorAll('h1');
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toContain('Your everyday developer toolbox.');
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.some((a) => a.textContent?.trim() === 'Open DUDE-DevTools' && a.getAttribute('href') === '/app')).toBe(true);
    expect(links.some((a) => a.textContent?.trim() === 'Download for Windows' && a.getAttribute('href') === '/desktop/')).toBe(true);
  });

  it('has a search form that opens Browse Tools with a q parameter', () => {
    const form = render().querySelector('form[role="search"]');
    expect(form?.getAttribute('action')).toBe('/tools');
    expect(form?.querySelector('input[name="q"]')).not.toBeNull();
  });

  it('links all 8 categories', () => {
    const el = render();
    expect(SEO_CATEGORIES).toHaveLength(8);
    for (const category of SEO_CATEGORIES) {
      expect(el.querySelector(`a[href="${category.route}/"]`), category.id).not.toBeNull();
    }
  });

  it('lists popular tools from the registry, with a dated comparison table', () => {
    const el = render();
    const popular = selectPopularTools(TOOL_METADATA);
    expect(popular.length).toBeGreaterThan(0);
    for (const tool of popular) expect(el.textContent).toContain(tool.title);
    expect(el.querySelector('table caption')?.textContent).toContain("Checked 2026-12-09 against each project's own README and website.");
    expect(el.textContent).toContain('DevToys');
    expect(el.textContent).toContain('Not stated');
  });

  it('gives every image alt text', () => {
    for (const img of Array.from(render().querySelectorAll('img'))) expect(img.getAttribute('alt')).toBeTruthy();
  });
});

describe('landing data', () => {
  it('drops popular ids the registry does not have', () => {
    const only = TOOL_METADATA.filter((t) => t.id === LANDING_POPULAR_TOOL_IDS[0]);
    expect(selectPopularTools(only, [LANDING_POPULAR_TOOL_IDS[0], 'no-such-tool']).map((t) => t.id)).toEqual([LANDING_POPULAR_TOOL_IDS[0]]);
  });

  it('keeps a value for every comparison cell', () => {
    for (const row of comparisonRows({ total: 10, web: 8, desktopOnly: 2 })) {
      expect(row.values).toHaveLength(4);
      for (const value of row.values) expect(value.length).toBeGreaterThan(0);
    }
    expect(comparisonRows({ total: 10, web: 8, desktopOnly: 2 }).find((r) => r.label === 'Tools')?.values[0]).toBe('10 (8 in the browser)');
  });
});
