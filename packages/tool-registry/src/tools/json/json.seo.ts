import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'JSON Formatter and Validator',
    description: 'Format, minify and validate JSON with line and column errors, a tree editor, structural compare and repair of broken JSON. Runs locally in your browser.',
    intro: 'Paste JSON to pretty-print, minify or validate it, browse it as an editable tree, or compare two documents structurally. It runs locally in your browser and nothing is uploaded, so it is safe for API responses and config files.',
    steps: [
        'Paste JSON into the input box, or use Open file to load a .json file.',
        'Pick Pretty, Minify or Validate, and choose 2 spaces, 4 spaces or Tab indentation for pretty output.',
        'Read the output, then use Copy or Save to take the result with you.',
        'If the JSON is invalid, check the line and column in the error and use Attempt repair to fix common problems.',
        'Switch to Tree to edit values in place, or Compare to see added, removed and changed paths between two documents.',
    ],
    faq: [
        { q: 'How do I validate JSON online?', a: 'Paste it in and choose Validate or Pretty. If the JSON is invalid, the tool shows the error message with the line and column where parsing failed.' },
        { q: 'Can it fix broken JSON?', a: 'Yes. When parsing fails, Attempt repair tries to fix common problems such as trailing commas, unquoted keys, single quotes and comments, and shows the repaired text.' },
        { q: 'Is my JSON uploaded anywhere?', a: 'No. Formatting, validation, tree editing, compare and repair all run locally in your browser, and nothing is sent to a server.' },
        { q: 'How does Compare work?', a: 'Compare parses the left and right JSON and lists each path that was added, removed or changed, with the old and new values. It compares structure, not raw text.' },
    ],
};
