import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? files(file) : /\.tsx?$/.test(file) && !/\.spec\.tsx?$/.test(file) ? [file] : [];
  });
}

describe('Android never runs Yjs in Hermes (PD-173)', () => {
  it('has no import of yjs, lib0 or the document, editor and collaboration packages anywhere under apps/mobile/src', () => {
    const forbidden = /(?:from|import\()\s*['"](?:yjs|lib0|y-protocols|@tiptap\/[^'"]*|@dude-devtools\/(?:savesphere-doc|savesphere-editor|collab-doc|collab-protocol))(?:\/[^'"]*)?['"]/;
    const offenders = files(root).filter(file => forbidden.test(readFileSync(file, 'utf8'))).map(file => path.relative(root, file));
    expect(offenders).toEqual([]);
    const manifest = JSON.parse(readFileSync(path.resolve(root, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).filter(name => /^(yjs|lib0|y-protocols|@tiptap\/)/.test(name) || /@dude-devtools\/(savesphere-doc|savesphere-editor|collab-doc)$/.test(name))).toEqual([]);
  });
});
