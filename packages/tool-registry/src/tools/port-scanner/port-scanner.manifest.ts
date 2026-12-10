import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'port-scanner',
    title: 'Port Scanner',
    description: 'Probe a bounded TCP and UDP port set on one host or CIDR.',
    category: 'developer',
    keywords: ['network', 'port', 'scanner'],
    route: '/tools/port-scanner',
    status: 'experimental',
    persistence: { input: 'none', preferences: 'none' },
    network: { required: true, detail: 'TCP/UDP probes to the reviewed hosts and ports, at most 1,024 per scan' },
    consequenceClass: ['network-scanning'],
    capabilities: [{ kind: 'platform', id: 'native-network', web: 'unavailable', note: 'runs live checks through the Windows desktop network bridge' }],
    io: { accepts: ['text'], produces: ['json'] }
};
