import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'dom-tree-viewer',
    title: 'DOM Tree Viewer',
    description: 'Parses HTML and renders it as a collapsible DOM tree — elements, attributes, text nodes, and comments.',
    category: 'developer',
    keywords: ['dom', 'html tree', 'dom viewer', 'html structure', 'element tree'],
    route: '/tools/dom-tree-viewer',
    status: 'verified',
    verification: {
        propertyTested: true,
        summary: 'DOM-backed properties verify generated element and text-node structure in parsed trees.',
    },
    persistence: { input: 'session', preferences: 'none' },
    io: { accepts: ['text'], produces: ['json'] }
};
