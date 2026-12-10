import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'js-playground',
    desktopOpen: { extensions: ['.js', '.ts'], inputKey: 'code' },
    title: 'JavaScript Playground',
    shortTitle: 'JS Playground',
    description: 'Run JavaScript snippets in a network-isolated sandbox with captured console output, uncaught errors, and a hard execution timeout.',
    category: 'developer',
    keywords: [
        'javascript',
        'js',
        'playground',
        'run',
        'execute',
        'console',
        'sandbox',
        'repl',
        'code',
    ],
    route: '/tools/js-playground',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Property-tested (fast-check) for core output shape and invariants.',
    },
    consequenceClass: ['code-execution'],
    persistence: { input: 'session', preferences: 'local' },
    execution: { worker: 'required' },
    network: { required: false },
    io: { accepts: ['text', 'file'], produces: ['text', 'file'] }
};
