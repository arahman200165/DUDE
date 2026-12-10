import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'CIDR Calculator for IPv4 Network and Host Range',
    description: 'Enter an IPv4 address with a prefix length to get the network and broadcast address, netmask, usable host range and total address count.',
    intro: 'Takes an IPv4 address and prefix, such as 192.168.1.10/24, and shows the network address, broadcast address, netmask, first and last usable host, total addresses and usable hosts. Runs locally in your browser; IPv4 only.',
    steps: [
        'Type an IPv4 address with a prefix length, for example 192.168.1.10/24.',
        'Read the network, broadcast and netmask values.',
        'Check the first and last usable addresses and the total and usable host counts.',
        'Edit the prefix to compare other block sizes.',
    ],
    faq: [
        { q: 'How many usable hosts does a CIDR block have?', a: 'Usable hosts are total addresses minus 2 for the network and broadcast addresses, so a /24 has 256 addresses and 254 usable hosts.' },
        { q: 'How are /31 and /32 handled?', a: 'They have no separate network and broadcast addresses. A /31 shows both of its addresses as usable, and a /32 shows its single address.' },
        { q: 'Does it support IPv6 or route aggregation?', a: 'No. This calculator covers IPv4 CIDR blocks only; IPv6 prefixes and route aggregation are not supported.' },
        { q: 'Is my input uploaded?', a: 'No. The calculation runs locally in your browser and nothing is uploaded.' },
    ],
};
