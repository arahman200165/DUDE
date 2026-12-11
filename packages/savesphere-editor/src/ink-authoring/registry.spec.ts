import { describe, expect, it, vi } from 'vitest';
import { InkAuthoringRegistry } from './registry.js';
import type { InkAuthoringController } from './controller.js';

describe('InkAuthoringRegistry', () => {
  it('refreshAll re-evaluates every registered block, and not one that left', () => {
    const registry = new InkAuthoringRegistry();
    const a = { refresh: vi.fn() } as unknown as InkAuthoringController;
    const b = { refresh: vi.fn() } as unknown as InkAuthoringController;
    registry.register(a);
    const leave = registry.register(b);
    registry.refreshAll();
    leave();
    registry.refreshAll();
    expect(a.refresh).toHaveBeenCalledTimes(2);
    expect(b.refresh).toHaveBeenCalledTimes(1);
  });
});
