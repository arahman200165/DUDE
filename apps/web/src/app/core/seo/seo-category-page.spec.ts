import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, type Data } from '@angular/router';
import type { ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CATEGORY_DATA_KEY } from './seo.routes';
import { SeoCategoryPage } from './seo-category-page';
import { publicToolsInCategory } from './seo-public';
import { SEO_CATEGORIES } from './seo-scope.generated';

function render(data: Data, params: Record<string, string>): HTMLElement {
  TestBed.configureTestingModule({ providers: [{ provide: ActivatedRoute, useValue: { snapshot: { data, paramMap: convertToParamMap(params) } } }] });
  const fixture = TestBed.createComponent(SeoCategoryPage);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('SeoCategoryPage', () => {
  const id: ToolCategory = 'security';
  const category = SEO_CATEGORIES.find((entry) => entry.id === id)!;

  const check = (el: HTMLElement): void => {
    const h1s = el.querySelectorAll('h1');
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toContain(`${category.label} tools`);
    const tools = publicToolsInCategory(id);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(el.querySelector(`a[href="${tool.route}/"]`), tool.id).not.toBeNull();
    for (const tool of tools) expect(el.textContent).toContain(tool.title);
    const others = SEO_CATEGORIES.filter((entry) => entry.id !== id);
    expect(others).toHaveLength(7);
    for (const other of others) expect(el.querySelector(`a[href="${other.route}/"]`), other.id).not.toBeNull();
    expect(el.querySelector(`a[href="${category.route}/"]`)).toBeNull();
  };

  it('renders the category from route data (prerender app)', () => {
    check(render({ [SEO_CATEGORY_DATA_KEY]: id }, {}));
  });

  it('renders the category from the route parameter (browser app)', () => {
    check(render({}, { category: id }));
  });
});
