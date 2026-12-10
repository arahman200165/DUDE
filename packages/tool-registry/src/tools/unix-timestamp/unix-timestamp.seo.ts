import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Unix Timestamp Converter and Epoch Time Tool',
    description: 'Convert Unix timestamps (seconds to nanoseconds) to dates and back. Also reads ISO 8601, HTTP-date and RFC 2822. Runs locally in your browser.',
    intro: 'Convert an epoch timestamp to a readable date, or pick a date and get its timestamp. It handles seconds through nanoseconds without losing precision, and also parses ISO 8601, HTTP-date and RFC 2822 strings. It runs locally in your browser.',
    steps: [
        'Paste an integer timestamp, an ISO 8601 date, an HTTP-date or an RFC 2822 date into the Timestamp to Date box, or click Now.',
        'Leave Unit on Auto-detect, or force Seconds, Milliseconds, Microseconds or Nanoseconds.',
        'Choose Local time or UTC under Display and read the converted date and the HTTP-date form.',
        'To go the other way, pick a date and time in the Date to Timestamp field and copy the result.',
    ],
    faq: [
        { q: 'How does it tell seconds from milliseconds?', a: 'With Auto-detect it counts digits: up to 12 digits is seconds, 13 to 15 is milliseconds, 16 to 18 is microseconds and 19 or more is nanoseconds. If your value is an unusual size, set the unit manually.' },
        { q: 'Can it convert a date back to a Unix timestamp?', a: 'Yes. Use the Date to Timestamp field, choose local time or UTC, and copy the result. The output is in seconds unless you select another unit, and Auto-detect uses seconds for this direction.' },
        { q: 'Which date formats can it read?', a: 'Integer epoch values, ISO 8601 (including RFC 3339), HTTP-date such as Tue, 14 Nov 2023 22:13:20 GMT, and RFC 2822. The result also shows the HTTP-date form, always in GMT.' },
        { q: 'Is anything uploaded when I convert a timestamp?', a: 'No. Conversion runs locally in your browser and nothing is uploaded.' },
    ],
};
