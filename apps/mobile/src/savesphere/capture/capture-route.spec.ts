import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sortRoutes } from 'expo-router/build/sortRoutes';

const app = resolve(__dirname, '../../../app');
const route = (name: string, dynamic: boolean) => ({ route: name, dynamic: dynamic ? [{ name: 'id', deep: false, notFound: false }] : null });

describe('the /savesphere/capture route', () => {
  it('is a static file that expo-router sorts before the dynamic [id] sibling, so it never opens an item', () => {
    const ordered = [route('savesphere/[id]', true), route('savesphere/capture', false)].sort(sortRoutes as never) as Array<{ route: string }>;
    expect(ordered.map((entry) => entry.route)).toEqual(['savesphere/capture', 'savesphere/[id]']);
  });

  it('exists next to [id] and is declared in the root stack with its own title', () => {
    expect(readFileSync(resolve(app, 'savesphere/capture.tsx'), 'utf8')).toContain('SaveSphereCaptureScreen');
    expect(readFileSync(resolve(app, 'savesphere/[id].tsx'), 'utf8')).toContain('SaveSphereItemScreen');
    expect(readFileSync(resolve(app, '_layout.tsx'), 'utf8')).toContain('<Stack.Screen name="savesphere/capture"');
  });
});
