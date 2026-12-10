import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'ULID Generator and Inspector',
    description: 'Generate ULIDs, optionally monotonic, and decode any ULID into its timestamp and randomness. Runs locally in your browser; nothing is uploaded.',
    intro: 'Generate sortable ULIDs or paste one to see the timestamp and random part it contains. Useful when you debug IDs in logs or databases. It runs locally in your browser and nothing is uploaded.',
    steps: [
        'Tick Monotonic if IDs created in the same millisecond must sort in order.',
        'Click Generate to add a new ULID to the list; the most recent 20 are kept.',
        'Click the copy button next to an ID to copy it.',
        'Paste a ULID into the Inspect box to see its decoded timestamp (ISO 8601) and randomness.',
    ],
    faq: [
        { q: 'What is a ULID?', a: 'A ULID is a 26-character identifier that encodes a millisecond timestamp followed by random data, written in Crockford base32. Because the timestamp comes first, ULIDs sort by creation time.' },
        { q: 'How do I get the date out of a ULID?', a: 'Paste it into the Inspect box. The tool decodes the first 10 characters into a timestamp shown in ISO format and displays the remaining random part.' },
        { q: 'What does the Monotonic option do?', a: 'It uses a monotonic generator, so ULIDs created within the same millisecond still increase in sort order instead of being fully random in that millisecond.' },
    ],
};
