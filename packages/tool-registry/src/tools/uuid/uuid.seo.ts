import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'UUID Generator and Inspector (v1, v4, v5, v7)',
    description: 'Generate v1, v3, v4, v5, v6 and v7 UUIDs, inspect a UUID\'s version and timestamp, and export the list. Runs locally in your browser; nothing is uploaded.',
    intro: 'Generate UUIDs in versions 1, 3, 4, 5, 6 and 7, including namespace-based v3 and v5, and inspect any UUID to see its version, variant and embedded timestamp. It runs locally in your browser.',
    steps: [
        'Choose a Version from the dropdown, such as v4 (random) or v7 (time-ordered).',
        'For v3 or v5, pick the DNS, URL, OID or X500 namespace or enter a custom namespace UUID, then type the name to hash.',
        'Press Generate. Each new UUID is added to the top of the list, which keeps the latest 20, and you can Copy any of them.',
        'Pick .txt, .json or .csv and press Download to export the list.',
        'To inspect a UUID, paste it into the Inspect box to see its version, variant and timestamp where one exists.',
    ],
    faq: [
        { q: 'Which UUID version should I use?', a: 'v4 is fully random and the common default. v7 is time-ordered, which suits database keys. v3 and v5 give the same UUID for the same namespace and name.' },
        { q: 'What is the difference between v3 and v5?', a: 'Both derive a UUID from a namespace and a name, so the output is repeatable. v3 uses MD5 and v5 uses SHA-1.' },
        { q: 'Can I find the timestamp inside a UUID?', a: 'For time-based versions (v1, v6 and v7), paste the UUID into Inspect and the tool shows the embedded timestamp along with its version and variant.' },
        { q: 'Are the UUIDs generated on a server?', a: 'No. They are generated locally in your browser and nothing is uploaded.' },
    ],
};
