import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_TOOL_DATA_KEY, SEO_TOOLS_DATA_KEY, buildSeoRoutes, selectSeoTools } from './seo.routes';

const tool = (id: string, order?: number): ToolMetadata => ({
  id,
  title: id.toUpperCase(),
  description: `The ${id} tool.`,
  category: 'data',
  keywords: [id],
  route: `/tools/${id}`,
  io: { accepts: ['text'], produces: ['text'] },
  ...(order === undefined ? {} : { pwaShortcut: { order } }),
});

describe('selectSeoTools', () => {
  it('takes the tools with a pwaShortcut in ascending order, up to the count', () => {
    const selected = selectSeoTools([tool('d', 4), tool('x'), tool('b', 2), tool('a', 1), tool('c', 3)], 3);
    expect(selected.map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('buildSeoRoutes', () => {
  const tools = [tool('a', 1), tool('b', 2)];
  const routes = buildSeoRoutes(tools);

  it('has a landing route plus exactly one route per tool', () => {
    expect(routes.map((r) => r.path)).toEqual(['', 'tools/a', 'tools/b']);
  });

  it('carries the tool metadata as route data', () => {
    expect(routes[1].data?.[SEO_TOOL_DATA_KEY]).toBe(tools[0]);
    expect(routes[2].data?.[SEO_TOOL_DATA_KEY]).toBe(tools[1]);
    expect(routes[0].data?.[SEO_TOOLS_DATA_KEY]).toBe(tools);
  });
});
