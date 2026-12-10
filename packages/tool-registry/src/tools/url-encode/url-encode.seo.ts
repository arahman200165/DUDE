import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'URL Encoder and Decoder (Percent-Encoding)',
    description: 'Percent-encode or decode text as a URL component or a full URI, with one-click swap and copy. Runs locally in your browser; nothing is uploaded.',
    intro: 'Percent-encode text for use in a URL, or decode an encoded string back to readable text. Choose component mode for query values or full URI mode for a whole address. It runs locally in your browser.',
    steps: [
        'Choose Encode or Decode with the toggle at the top.',
        'Pick a Mode: Component (encodeURIComponent) or Full URI (encodeURI).',
        'Type or paste your text into the input box; the result appears below as you type.',
        'Click Copy to take the output, or Swap to move the output back into the input and flip the operation.',
    ],
    faq: [
        { q: 'What is the difference between component and full URI mode?', a: 'Component mode, like encodeURIComponent, also escapes characters such as / ? & = # and is meant for a single query value or path segment. Full URI mode, like encodeURI, leaves those characters alone so a whole URL keeps its structure.' },
        { q: 'Does decoding turn a plus sign into a space?', a: 'No. Decoding uses decodeURIComponent or decodeURI, which only handle percent sequences such as %20. A plus sign stays a plus sign, so replace it yourself if the string came from an HTML form.' },
        { q: 'Why do I get an invalid percent-encoding error?', a: 'The input contains a percent sign that is not followed by a valid hex sequence, or the escaped bytes do not form valid UTF-8. Fix or remove the stray percent sign and try again.' },
    ],
};
