import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'error-code-reference',
    title: 'Error Code Reference',
    description: 'Searchable reference of Windows/Win32/HRESULT, POSIX errno, Linux signals, SQL, TLS alert, and DNS response codes.',
    category: 'developer',
    keywords: [
        'error code',
        'hresult',
        'win32',
        'errno',
        'posix',
        'signal',
        'sqlstate',
        'tls alert',
        'dns rcode',
        'reference',
    ],
    route: '/tools/error-code-reference',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'Fuzz-tested arbitrary search input handling and category-scoped search results with fixed-seed fast-check.',
    },
    persistence: { input: 'local', preferences: 'none' },
    io: { accepts: ['text'], produces: ['text'] }
};
