import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'cURL Command Converter to Code',
    description: 'Paste a cURL command, edit its method, URL, headers and body, and export it as code in 15 formats including Python, Go and fetch.',
    intro: 'Parses a pasted cURL command into method, URL, query params, headers, body and basic auth, lets you edit each part, and exports it as code in 15 formats. Runs locally in your browser; nothing is uploaded.',
    steps: [
        'Paste your cURL command into the Raw command box.',
        'Check the parsed method, URL, query params, headers, body and Basic auth on the right, and edit any of them.',
        'Pick a language or format from the Export as menu, such as Python (requests), Go (net/http) or JavaScript (fetch).',
        'Click Copy code to copy the generated snippet.',
    ],
    faq: [
        { q: 'Which languages can I convert a cURL command to?', a: '15 formats: JavaScript (fetch), Python (requests and httpx), Raw HTTP/1.1, Node.js (axios), C#, Go, PowerShell, Java, Kotlin, Rust, PHP, Ruby, Dart and Swift.' },
        { q: 'Does the tool send my request or upload my command?', a: 'No. The command is parsed and converted in your browser. The tool does not execute the request and nothing is uploaded.' },
        { q: 'Can I edit the command after pasting it?', a: 'Yes. Change the method, URL, query params, headers, body or Basic auth in the editor, or switch a body between raw text and a multipart form, and the exported code updates.' },
    ],
};
