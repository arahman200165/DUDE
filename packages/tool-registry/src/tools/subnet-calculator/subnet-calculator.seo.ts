import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'IPv4 Subnet Calculator: Split a Network into Subnets',
    description: 'Split an IPv4 network into a number of equal subnets or into subnets of a chosen prefix length and see each subnet\'s range and host count.',
    intro: 'Divides an IPv4 base network, such as 192.168.1.0/24, into equal subnets by count or by new prefix length. The table lists each subnet, its broadcast address, usable range and usable hosts. Runs locally in your browser.',
    steps: [
        'Enter the base network in IP/prefix form, for example 192.168.1.0/24.',
        'Choose Split into N subnets or Split into /prefix subnets.',
        'Enter the subnet count or the new prefix length.',
        'Read the table of subnets, broadcast addresses, usable ranges and usable hosts.',
    ],
    faq: [
        { q: 'How does splitting by subnet count work?', a: 'The count is rounded up to the next power of two, and that many bits are added to the prefix. Asking for 3 subnets of a /24 gives 4 subnets of /26.' },
        { q: 'Does it support IPv6?', a: 'No. This tool handles IPv4 only.' },
        { q: 'Is there a limit on the number of subnets?', a: 'Yes. The tool shows up to 4096 subnets and returns an error if your split would produce more.' },
        { q: 'Is my input uploaded?', a: 'No. The calculation runs locally in your browser and nothing is uploaded.' },
    ],
};
