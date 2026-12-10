import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
const rootYjs = resolve(import.meta.dirname, '../../../../../node_modules/yjs/dist/yjs.mjs');
// one Yjs instance for the canvas code, the ink store (which has its own node_modules copy) and the repo's tiptap
export default defineConfig({ resolve: { alias: { yjs: rootYjs } }, test: { include: ['*.test.ts'], testTimeout: 120000, hookTimeout: 120000 } });
