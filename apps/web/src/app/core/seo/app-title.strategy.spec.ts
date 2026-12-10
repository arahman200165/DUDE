import { TestBed } from '@angular/core/testing';
import type { RouterStateSnapshot } from '@angular/router';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { HostKind } from '../platform/host-kind';
import { PlatformService } from '../platform/platform.service';
import { AppTitleStrategy } from './app-title.strategy';
import { seoUrl, type SeoHeadData } from './seo-head';
import { SeoHeadService } from './seo-head.service';
import { isPublicTool } from './seo-public';

const publicTool = TOOL_METADATA.find((tool) => isPublicTool(tool))!;
const desktopTool = TOOL_METADATA.find((tool) => !isPublicTool(tool))!;

function setup(hostKind: HostKind): { heads: SeoHeadData[]; derive: (url: string) => SeoHeadData | undefined } {
  const heads: SeoHeadData[] = [];
  TestBed.configureTestingModule({ providers: [{ provide: PlatformService, useValue: { hostKind } }] });
  vi.spyOn(TestBed.inject(SeoHeadService), 'apply').mockImplementation((head) => void heads.push(head));
  const strategy = TestBed.inject(AppTitleStrategy);
  const derive = (url: string): SeoHeadData | undefined => {
    heads.length = 0;
    strategy.updateTitle({ url, root: { data: {}, firstChild: null } } as unknown as RouterStateSnapshot);
    return heads[0];
  };
  return { heads, derive };
}

function clearCanonical(): void {
  document.head.querySelectorAll('link[rel="canonical"]').forEach((el) => el.remove());
}

describe('AppTitleStrategy', () => {
  beforeEach(clearCanonical);
  afterEach(clearCanonical);

  it('the registry has both a public and a desktop-only tool to test against', () => {
    expect(publicTool).toBeDefined();
    expect(desktopTool).toBeDefined();
  });

  describe('on the public web build', () => {
    it.each(['/', '/tools', '/tools/category/data', '/desktop', publicTool.route])('%s is indexable', (url) => {
      const head = setup('web-standalone').derive(url);
      expect(head?.path).not.toBeNull();
    });

    it('derives the canonical path of the page', () => {
      const { derive } = setup('web-standalone');
      expect(derive('/tools/category/data/')?.path).toBe('/tools/category/data');
      expect(derive(`${publicTool.route}?q=1#x`)?.path).toBe(publicTool.route);
    });

    it('a desktop-only tool is noindex', () => {
      const head = setup('web-standalone').derive(desktopTool.route);
      expect(head).toBeDefined();
      expect(head?.path).toBeNull();
    });

    it.each(['/app', '/settings/general'])('%s is noindex', (url) => {
      expect(setup('web-standalone').derive(url)?.path).toBeNull();
    });

    it('leaves a head alone when the document already carries its canonical (a prerendered page)', () => {
      const { derive } = setup('web-standalone');
      const link = document.createElement('link');
      link.setAttribute('rel', 'canonical');
      link.setAttribute('href', seoUrl('/tools'));
      document.head.appendChild(link);
      expect(derive('/tools')).toBeUndefined();
      expect(derive('/desktop')).toBeDefined();
    });
  });

  describe.each<HostKind>(['desktop', 'hub-web'])('on the %s host', (host) => {
    it.each(['/', '/tools', '/tools/category/data', '/desktop', publicTool.route, desktopTool.route, '/app'])('%s is noindex', (url) => {
      const head = setup(host).derive(url);
      expect(head).toBeDefined();
      expect(head?.path).toBeNull();
    });
  });
});
