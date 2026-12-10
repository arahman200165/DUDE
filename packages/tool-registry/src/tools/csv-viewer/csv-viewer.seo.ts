import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'CSV Viewer and CSV to JSON Converter',
    description: 'View CSV as a table and convert between CSV and JSON with comma, semicolon or tab delimiters. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste or open a CSV file to see it as a table, or convert it to JSON. It also converts a JSON array back to CSV. You can choose the delimiter and whether the first row is a header. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Paste CSV into the left pane, drop a file on it, or use the open button.',
        'Pick CSV to JSON or JSON to CSV as the direction.',
        'Choose the delimiter (comma, semicolon or tab) and tick or untick Header row.',
        'Switch between the Table and JSON views of the result.',
        'Copy the output or save it as a file.',
    ],
    faq: [
        { q: 'How do I convert CSV to JSON?', a: 'Paste the CSV, keep the direction on CSV to JSON and, if the first row has column names, leave Header row ticked. The JSON appears in the right pane.' },
        { q: 'Can it open semicolon or tab separated files?', a: 'Yes. Use the Delimiter menu to choose comma, semicolon or tab.' },
        { q: 'What JSON can be converted to CSV?', a: 'A JSON array of objects or an array of arrays. Other JSON shapes return an error message.' },
    ],
};
