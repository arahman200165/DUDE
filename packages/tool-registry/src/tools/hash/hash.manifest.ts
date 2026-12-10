import type { ToolMetadata } from "@dude-devtools/domain/shared/models/tool-metadata.model";
export const manifest: ToolMetadata = {
    id: 'hash',
    title: 'Hash Generator',
    description: 'MD5, SHA-1, SHA-256, SHA-384, and SHA-512 digests for text.',
    category: 'security',
    keywords: ['hash', 'checksum', 'md5', 'sha1', 'sha256', 'sha512', 'digest'],
    route: '/tools/hash',
    pwaShortcut: { order: 6 },
    status: 'verified',
    verification: {
        vectors: ['NIST FIPS 180/202 "abc" vectors', 'official BLAKE2/BLAKE3 test vectors', 'CRC RevEng check values', 'xxHash spec vectors'],
        summary: 'Every one of the 15 supported algorithms is tested against its official published test vector, not just self round-trip.',
    },
    consequenceClass: ['crypto'],
    persistence: { input: 'session', preferences: 'local' },
    execution: { worker: 'required' },
    io: { accepts: ['text'], produces: ['text'] }
};
