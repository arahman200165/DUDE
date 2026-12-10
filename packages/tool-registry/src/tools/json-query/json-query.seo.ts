import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'JSONPath and JMESPath Tester Online',
    description: 'Test JSONPath and JMESPath expressions against your JSON and see the matching result instantly. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste JSON, choose JSONPath or JMESPath and type a query to see what it returns. Handy for writing and debugging expressions before putting them in code or config. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Paste your JSON into the left pane, drop a .json file on it, or use the open button.',
        'Choose JSONPath or JMESPath.',
        'Type your expression, for example $.store.book[*].title for JSONPath or store.book[*].title for JMESPath.',
        'Read the result in the right pane, then copy it or save it as a .json file.',
    ],
    faq: [
        { q: 'What is the difference between JSONPath and JMESPath?', a: 'Both query JSON. JSONPath expressions start from $ and resemble XPath, while JMESPath uses a different syntax with functions and projections. This tool supports both.' },
        { q: 'Why do I get an error instead of a result?', a: 'The JSON may be invalid, or the expression may not parse in the selected language. The error panel shows the message.' },
        { q: 'Does my JSON leave my device?', a: 'No. The query is evaluated locally in your browser and nothing is uploaded.' },
    ],
};
