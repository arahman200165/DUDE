import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Query String Parser and Builder',
    description: 'Parse a query string or URL into editable key/value pairs, or build one from scratch and copy it as a form-urlencoded body. Runs locally in your browser.',
    intro: 'Paste a query string or full URL to see its parameters as editable key/value rows, or add pairs to build a new one. Duplicate keys are kept in order. It runs locally in your browser and nothing is uploaded.',
    steps: [
        'Paste a query string or full URL into the left box.',
        'Review and edit keys and values in the Parameters list on the right.',
        'Click Add pair to create a new parameter, or Remove to delete one.',
        'Click Copy query string, or Copy as request body for the version without the leading question mark.',
    ],
    faq: [
        { q: 'How do I parse a URL query string?', a: 'Paste the URL or just the part after the question mark into the left box. Each parameter appears as a key and value row, decoded for reading.' },
        { q: 'Does it support repeated keys?', a: 'Yes. Repeated keys are kept as separate rows in their original order.' },
        { q: 'What is Copy as request body for?', a: 'It copies the same encoded text without a leading question mark, ready to use as an application/x-www-form-urlencoded request body.' },
    ],
};
