import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'lockfile-inspector',
    title: 'Lockfile Inspector',
    description: 'Parses a package-lock.json, pnpm-lock.yaml, or yarn.lock into a searchable table of resolved package versions and their dependencies.',
    category: 'developer',
    keywords: [
        'lockfile',
        'package-lock',
        'pnpm-lock',
        'yarn.lock',
        'npm',
        'pnpm',
        'yarn',
        'dependencies',
    ],
    route: '/tools/lockfile-inspector',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Property-tested (fast-check) for core output shape and invariants.',
    },
    persistence: { input: 'none', preferences: 'local' },
    io: { accepts: ['text', 'file'], produces: ['table'] }
};
