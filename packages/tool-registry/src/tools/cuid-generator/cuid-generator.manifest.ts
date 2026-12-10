import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'cuid-generator',
    title: 'CUID Generator',
    description: 'Generates collision-resistant CUID2 identifiers with a configurable count and length.',
    category: 'developer',
    keywords: ['cuid', 'cuid2', 'generate', 'identifier', 'collision-resistant'],
    route: '/tools/cuid-generator',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Generator-tested (fast-check): requested count/length and CUID2 validity across supported lengths.',
    },
    persistence: { input: 'session', preferences: 'local' },
    io: { accepts: ['json'], produces: ['text'] }
};
