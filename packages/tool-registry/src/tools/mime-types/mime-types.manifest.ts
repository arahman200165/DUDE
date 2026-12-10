import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'mime-types',
    title: 'MIME Type Reference',
    description: 'Searchable reference of common IANA-registered MIME types with file-extension lookups.',
    category: 'web',
    keywords: ['mime', 'media type', 'content-type', 'file extension', 'reference'],
    route: '/tools/mime-types',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Fuzz-tested (fast-check): filterMimeTypes never throws over arbitrary text/top-level-type combinations against the real MIME table, and stays within its MIME_RESULTS_LIMIT/truncated invariant.',
    },
    persistence: { input: 'local', preferences: 'local' },
    io: { accepts: ['text'], produces: ['json'] }
};
