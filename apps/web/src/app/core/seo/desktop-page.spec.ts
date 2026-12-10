import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DESKTOP_SCOOP_COMMAND, DESKTOP_WINGET_COMMAND, DesktopPage } from './desktop-page';
import { SEO_RELEASES_URL } from './seo-head';
import { desktopOnlyTools } from './seo-public';

function render(): HTMLElement {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(DesktopPage);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('DesktopPage', () => {
  it('has one H1, the releases link and both install commands', () => {
    const el = render();
    expect(el.querySelectorAll('h1')).toHaveLength(1);
    expect(el.querySelector(`a[href="${SEO_RELEASES_URL}"]`)).not.toBeNull();
    expect(el.textContent).toContain(DESKTOP_SCOOP_COMMAND);
    expect(el.textContent).toContain(DESKTOP_WINGET_COMMAND);
  });

  it('lists every desktop-only tool', () => {
    const el = render();
    const tools = desktopOnlyTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(el.textContent, tool.id).toContain(tool.title);
  });
});
