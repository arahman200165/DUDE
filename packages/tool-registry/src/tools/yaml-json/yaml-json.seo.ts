import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'YAML to JSON and JSON to YAML Converter',
    description: 'Convert YAML to JSON or JSON to YAML in either direction, with a choice of JSON indentation. Runs locally in your browser and nothing is uploaded.',
    intro: 'Turn a YAML config into JSON, or JSON into YAML, side by side. Parse errors are shown with the parser\'s message. It runs locally in your browser and nothing is uploaded.',
    steps: [
        'Choose a direction: YAML to JSON or JSON to YAML.',
        'Paste your input in the left pane, or use Open file to load a file.',
        'For YAML to JSON, pick 2 spaces, 4 spaces or Tab as the JSON indent.',
        'Read the result in the right pane, then Copy or Save it. Use Swap to convert the output back the other way.',
    ],
    faq: [
        { q: 'How do I convert YAML to JSON?', a: 'Select YAML to JSON, paste your YAML on the left and the JSON appears on the right. Copy it or save it as a .json file.' },
        { q: 'Why does my YAML fail to convert?', a: 'The YAML has a syntax error, such as bad indentation or a stray character. The error panel shows the parser\'s message, which usually names the line.' },
        { q: 'Are YAML comments kept when converting?', a: 'No. JSON has no comments, so comments in YAML are dropped when you convert to JSON.' },
        { q: 'Is my data uploaded?', a: 'No. Conversion runs locally in your browser, and nothing is sent to a server.' },
    ],
};
