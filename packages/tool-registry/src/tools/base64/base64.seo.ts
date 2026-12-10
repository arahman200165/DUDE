import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Base64 Encoder and Decoder',
    description: 'Encode text to Base64 or decode Base64 back to text, with UTF-8 support for accents, symbols and emoji. Runs locally in your browser; nothing is uploaded.',
    intro: 'Convert text to Base64 and back with correct UTF-8 handling, so multi-byte characters round-trip. It runs locally in your browser and nothing is uploaded. It handles text, not files or images.',
    steps: [
        'Choose Encode to turn text into Base64, or Decode to turn Base64 into text.',
        'Type or paste your input into the box.',
        'Read the result in the output box and press Copy.',
        'Press Swap to move the output into the input and flip direction, or Clear to start over.',
    ],
    faq: [
        { q: 'Does it handle Unicode and emoji?', a: 'Yes. Text is encoded as UTF-8 before Base64 conversion and decoded the same way, so accented characters, non-Latin scripts and emoji round-trip correctly.' },
        { q: 'Why do I get Invalid Base64 input?', a: 'The input is not valid standard Base64, or the decoded bytes are not valid UTF-8 text. This tool decodes to text, so binary data such as an image will fail.' },
        { q: 'Is anything sent to a server?', a: 'No. Encoding and decoding run locally in your browser, and nothing is uploaded.' },
    ],
};
