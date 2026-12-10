// Bundled with esbuild (spike) to write the Hub's own Samsung fixtures to disk; never imported by the product.
import { writeFileSync, mkdirSync } from 'node:fs';
import { inkNotePdf, mixedNotePdf, textNotePdf } from '../../../../../../apps/hub/src/savesphere/import/importers/samsung-notes/samsung-fixtures.ts';
mkdirSync('samsung/hub-fixtures', { recursive: true });
writeFileSync('samsung/hub-fixtures/inkNotePdf.pdf', inkNotePdf());
writeFileSync('samsung/hub-fixtures/mixedNotePdf.pdf', mixedNotePdf());
writeFileSync('samsung/hub-fixtures/textNotePdf.pdf', textNotePdf());
