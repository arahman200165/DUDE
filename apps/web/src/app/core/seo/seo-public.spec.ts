import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import { TOOL_CATEGORIES } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { desktopOnlyTools, isPublicTool, publicToolsInCategory } from './seo-public';
import { SEO_TOOL_COUNTS, SEO_WEB_ALLOW_LIST } from './seo-scope.generated';

describe('seo-public', () => {
  const publicCount = TOOL_CATEGORIES.reduce((sum, id) => sum + publicToolsInCategory(id).length, 0);

  it('splits the registry into public and desktop-only tools with nothing lost', () => {
    expect(desktopOnlyTools().length + publicCount).toBe(TOOL_METADATA.length);
  });

  it('agrees with the generator on the scope counts', () => {
    expect(publicCount).toBe(SEO_TOOL_COUNTS.web);
    expect(desktopOnlyTools().length).toBe(SEO_TOOL_COUNTS.desktopOnly);
    expect(TOOL_METADATA.length).toBe(SEO_TOOL_COUNTS.total);
  });

  it('treats every allow-listed id as public', () => {
    for (const id of SEO_WEB_ALLOW_LIST) {
      const tool = TOOL_METADATA.find((entry) => entry.id === id);
      expect(tool, id).toBeDefined();
      expect(isPublicTool(tool!), id).toBe(true);
    }
  });

  it('sorts by title', () => {
    for (const id of TOOL_CATEGORIES) {
      const titles = publicToolsInCategory(id).map((tool) => tool.title);
      expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b, 'en')));
    }
  });
});
