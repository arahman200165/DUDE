// Maps `./x.js` imports to `./x.ts` when only the .ts exists (the repo's source convention), so the spike can import repo TS by relative path.
import { register } from 'node:module';
register('./ts-resolve-hook.mjs', import.meta.url);
