import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'yaml-json',
    desktopOpen: { extensions: ['.yaml', '.yml'], inputKey: 'input' },
    title: 'YAML ↔ JSON Converter',
    description: 'Convert between YAML and JSON, in either direction.',
    category: 'data',
    keywords: ['yaml', 'json', 'convert', 'yml', 'data'],
    route: '/tools/yaml-json',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Round-trip tested generated JSON-compatible values through YAML and back to JSON.',
    },
    persistence: { input: 'session', preferences: 'local' },
    execution: { worker: 'optional' },
    io: { accepts: ['text', 'json', 'file'], produces: ['json', 'text', 'file'] }
};
