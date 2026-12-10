import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'HMAC Generator for SHA-256, SHA-512 and More',
    description: 'Generate HMAC-SHA1, SHA-256, SHA-384 or SHA-512 codes from a message and secret key, with UTF-8, hex or Base64 keys. Runs locally in your browser.',
    intro: 'Enter a message and a secret key, pick a hash and get the HMAC as a hex string. The key can be plain text, hex or Base64. It uses the Web Crypto API in your browser, so nothing is uploaded.',
    steps: [
        'Type or paste the message into the Message box.',
        'Enter the secret key and choose how it is encoded: UTF-8, hex or Base64.',
        'Select the hash: SHA-1, SHA-256, SHA-384 or SHA-512.',
        'Click Compute, then copy the hex result.',
    ],
    faq: [
        { q: 'What is an HMAC?', a: 'A hash-based message authentication code. It combines a secret key with a message and a hash function so the receiver can check the message is intact and came from someone with the key.' },
        { q: 'Which hash algorithms are supported?', a: 'SHA-1, SHA-256, SHA-384 and SHA-512. MD5 is not offered.' },
        { q: 'Is my secret key sent anywhere?', a: 'No. The HMAC is computed locally with your browser\'s Web Crypto API and nothing is uploaded. Avoid pasting production secrets on shared machines.' },
    ],
};
