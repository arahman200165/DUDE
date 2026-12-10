import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Hash Generator - MD5, SHA-256, SHA-512 and More',
    description: 'Generate MD5, SHA-1, SHA-2, SHA-3, BLAKE, xxHash and CRC checksums for any text. Runs locally in your browser; nothing is uploaded.',
    intro: 'Hash text with 15 algorithms, including MD5, SHA-1, SHA-256, SHA-384, SHA-512, SHA-3, BLAKE2, BLAKE3, xxHash and CRC. Pick as many as you like and get all the hex digests at once. It runs locally in your browser.',
    steps: [
        'Type or paste the text to hash into the input box.',
        'Tick the algorithms you want, grouped as Legacy, SHA-2, SHA-3, BLAKE, xxHash and CRC.',
        'Press Compute. Use Cancel if a large input is taking too long.',
        'Copy any hex digest with its Copy button.',
    ],
    faq: [
        { q: 'Which hash algorithms are supported?', a: 'MD5, SHA-1, SHA-256, SHA-384, SHA-512, SHA3-256, SHA3-384, SHA3-512, BLAKE2b, BLAKE2s, BLAKE3, XXH32, XXH64, CRC32 and CRC64.' },
        { q: 'Is MD5 or SHA-1 safe for passwords?', a: 'No. MD5 and SHA-1 are broken for security use, and plain fast hashes are unsuitable for storing passwords. Use them only for checksums and legacy compatibility.' },
        { q: 'Is my text uploaded?', a: 'No. Hashing runs locally in your browser, and nothing is sent to a server. The tool hashes text you type or paste, not files.' },
    ],
};
