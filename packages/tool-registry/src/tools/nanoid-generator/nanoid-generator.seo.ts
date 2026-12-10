import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'NanoID Generator with Custom Length and Alphabet',
    description: 'Generate NanoIDs with your own count, length and optional custom alphabet. Runs locally in your browser; nothing is uploaded or sent anywhere.',
    intro: 'Create URL-safe random NanoIDs in bulk. Set how many, how long, and optionally restrict the characters used. Built for developers who need test data, keys or short public IDs. It runs locally in your browser.',
    steps: [
        'Set Count (1 to 1000) and Length (1 to 512).',
        'Leave Custom alphabet empty to use the standard URL-safe alphabet, or type your own characters (at least 2 distinct).',
        'Click Generate to produce the IDs.',
        'Use the copy button beside any ID to copy it, or Clear to empty the list.',
    ],
    faq: [
        { q: 'What characters does a NanoID use by default?', a: 'The default alphabet is A-Z, a-z, 0-9, underscore and hyphen, which is safe to use in URLs without encoding.' },
        { q: 'Can I use my own alphabet?', a: 'Yes. Type the characters you want in the Custom alphabet field, such as digits only. It needs at least 2 distinct characters, and shorter alphabets need longer IDs to stay unique.' },
        { q: 'How many NanoIDs can I generate at once?', a: 'Up to 1000 per click, each from 1 to 512 characters long.' },
    ],
};
