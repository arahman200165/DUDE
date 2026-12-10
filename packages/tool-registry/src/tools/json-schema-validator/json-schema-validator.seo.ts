import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'JSON Schema Validator for Draft-07 and 2020-12',
    description: 'Validate a JSON document against a Draft-07 or 2020-12 JSON Schema and see every error with its path. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste a JSON Schema and a JSON instance to see whether the instance is valid. Every failing check is listed with its path and keyword. The draft is detected from the schema\'s $schema, or you can force Draft-07 or 2020-12. It runs locally in your browser.',
    steps: [
        'Paste your JSON Schema into the Schema pane, or drop or open a .json file.',
        'Paste the JSON you want to check into the Instance pane.',
        'Leave the draft on Auto, which reads $schema, or choose Draft-07 or 2020-12.',
        'Read the result: a Valid message, or a list of errors with instance path and keyword. Use Copy errors to share them.',
    ],
    faq: [
        { q: 'Which JSON Schema versions are supported?', a: 'Draft-07 and 2020-12. In Auto mode, a $schema containing 2020-12 selects 2020-12, and anything else, including no $schema, is treated as Draft-07.' },
        { q: 'Does it report all errors or just the first?', a: 'All of them. The result lists each failing check with its instance path, the keyword that failed, and a message.' },
        { q: 'What happens if my schema or JSON is malformed?', a: 'You get a clear message saying whether the schema or the instance is not valid JSON, or that the schema could not be used. Fix the syntax and validation runs again.' },
        { q: 'Is my data uploaded anywhere?', a: 'No. Validation runs locally in your browser and nothing is uploaded.' },
    ],
};
