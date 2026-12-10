import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'User-Agent Parser: Browser, OS and Device',
    description: 'Paste a User-Agent string to see its browser, engine, operating system, device and CPU details. Runs locally in your browser; nothing is uploaded.',
    intro: 'Break a User-Agent string into browser, rendering engine, OS, device type, vendor, model and CPU architecture. Handy when you debug logs or support tickets. It runs locally in your browser and nothing is uploaded.',
    steps: [
        'Paste a User-Agent string into the text box.',
        'Or click Use my browser\'s UA to fill in your own browser\'s string.',
        'Read the Browser, Engine, OS, Device and CPU architecture fields below.',
        'Use the copy button to copy the string, or Clear to start over.',
    ],
    faq: [
        { q: 'How do I find my own User-Agent string?', a: 'Click Use my browser\'s UA and the tool fills in the string your current browser reports, then parses it.' },
        { q: 'Why are some fields empty?', a: 'A User-Agent string only contains what the client chose to report. Fields it does not mention, such as device model on desktop browsers, show a dash.' },
        { q: 'Is a User-Agent string reliable for identifying a browser?', a: 'Not fully. Clients can change or shorten it, so treat parsed results as a best guess rather than proof.' },
    ],
};
