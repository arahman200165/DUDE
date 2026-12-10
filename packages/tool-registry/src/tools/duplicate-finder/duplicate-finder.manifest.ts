import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'duplicate-finder',
    title: 'Duplicate Finder',
    description: 'Finds duplicate lines or duplicate words in text, with counts and one-click removal.',
    category: 'text',
    keywords: ['duplicate', 'dedupe', 'lines', 'words', 'unique', 'remove duplicates'],
    route: '/tools/duplicate-finder',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Fuzz-tested (fast-check): removeDuplicateLines never grows the line count, is idempotent, and its output always passes findDuplicateLines with zero duplicates left.',
    },
    persistence: { input: 'session', preferences: 'local' },
    io: { accepts: ['text'], produces: ['json', 'text'] }
};
