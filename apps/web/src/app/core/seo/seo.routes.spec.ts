import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { selectSeoTools } from './seo.routes';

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
