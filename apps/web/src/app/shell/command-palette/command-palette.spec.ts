import { ApplicationRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { OverlayContainer } from '@angular/cdk/overlay';
import { routes } from '../../core/routing/app.routes';
import { TOOL_DEFINITIONS } from '../../core/registry/tool-definitions';
import { TOOL_CATEGORIES } from "@dude-devtools/shared-types/shared/models/tool-category.model";
import { CommandPaletteService } from './command-palette.service';
import { TOOL_COMMAND_SOURCE_PROVIDERS } from '../../core/registry/tool-command-source';
import { NAVIGATION_COMMAND_SOURCE_PROVIDERS } from '../navigation-command-source';

describe('CommandPalette', () => {
  let service: CommandPaletteService;
  let router: Router;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter(routes), ...TOOL_COMMAND_SOURCE_PROVIDERS, ...NAVIGATION_COMMAND_SOURCE_PROVIDERS],
    });
    service = TestBed.inject(CommandPaletteService);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    service.close();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  async function stable(): Promise<void> {
    await TestBed.inject(ApplicationRef).whenStable();
  }

  it('opens with the search input auto-focused', async () => {
    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input');
    expect(input).toBeTruthy();
    expect(document.activeElement).toBe(input);
  });

  it('focuses the search input synchronously, so keys typed right after opening are not lost', () => {
    service.open();

    expect(document.activeElement).toBe(document.querySelector<HTMLInputElement>('input'));
  });

  it('filters results as the query changes', async () => {
    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input')!;

    input.value = 'json';
    input.dispatchEvent(new Event('input'));
    await stable();
    expect(document.querySelectorAll('button').length).toBeGreaterThan(0);

    input.value = 'zzz-nonexistent';
    input.dispatchEvent(new Event('input'));
    await stable();
    expect(document.querySelectorAll('button').length).toBe(0);
  });

  it('navigates to the selected tool and closes on Enter', async () => {
    const navigateSpy = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);

    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await stable();

    // With an empty query the palette's default order is TOOL_DEFINITIONS' registration
    // order grouped by category (TOOL_CATEGORIES order) — compute the expected first result
    // the same way instead of hard-coding a tool id, which shifts whenever the (now
    // alphabetically-generated, per Phase 22) registry order does.
    const firstCategoryWithTools = TOOL_CATEGORIES.find((category) =>
      TOOL_DEFINITIONS.some((tool) => tool.category === category),
    )!;
    const expectedFirstTool = TOOL_DEFINITIONS.find((tool) => tool.category === firstCategoryWithTools)!;

    expect(navigateSpy).toHaveBeenCalledWith(expectedFirstTool.route);
    expect(document.querySelector('input')).toBeNull();
  });

  it('closes without navigating on Escape', async () => {
    const navigateSpy = vi.spyOn(router, 'navigateByUrl');

    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await stable();

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(document.querySelector('input')).toBeNull();
  });

  it('wraps from the first result to the last on ArrowUp', async () => {
    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input')!;
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.length).toBeGreaterThan(1);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await stable();

    const selected = document.querySelectorAll<HTMLButtonElement>('button.border-l-accent');
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(buttons.at(-1));
  });

  it('wraps from the last result back to the first on ArrowDown', async () => {
    service.open();
    await stable();

    const input = document.querySelector<HTMLInputElement>('input')!;
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('button'));

    for (let i = 0; i < buttons.length; i++) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    }
    await stable();

    const selected = document.querySelectorAll<HTMLButtonElement>('button.border-l-accent');
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(buttons[0]);
  });
  async function firstResultAfterTyping(query: string): Promise<string> {
    const navigateSpy = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    service.open();
    await stable();
    const input = document.querySelector<HTMLInputElement>('input')!;
    input.value = query;
    input.dispatchEvent(new Event('input'));
    await stable();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await stable();
    return String(navigateSpy.mock.calls[0]?.[0]);
  }

  it('opens Browse Tools first for "browse" (title prefix outranks tool description hits)', async () => {
    expect(await firstResultAfterTyping('browse')).toBe('/tools');
  });

  it.each(['base64', 'json'])('still opens a tool whose title starts with "%s" first', async (query) => {
    const route = await firstResultAfterTyping(query);
    const opened = TOOL_DEFINITIONS.find((tool) => tool.route === route);
    expect(opened?.title.toLowerCase().startsWith(query)).toBe(true);
  });
});
