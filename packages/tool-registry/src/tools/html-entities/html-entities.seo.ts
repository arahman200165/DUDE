import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'HTML Entity Encoder and Decoder',
    description: 'Encode text as HTML entities or decode named and numeric entities back to text, locally in your browser. Handles the full HTML entity list.',
    intro: 'Escapes text into HTML entities, or decodes named and numeric entities back to plain text, using the browser\'s own HTML parser so every entity in the HTML spec is handled. Runs locally in your browser; nothing is uploaded.',
    steps: [
        'Choose Encode or Decode.',
        'Type or paste your text (or HTML with entities) into the input box.',
        'When encoding, optionally tick Encode all non-ASCII as numeric entities.',
        'Copy the result from the output box, or click Swap to feed it back in the other direction.',
    ],
    faq: [
        { q: 'Which characters does Encode convert?', a: 'It escapes &, < and > by default. With the non-ASCII option on, every character above code point 127 also becomes a numeric entity like &#169;.' },
        { q: 'Does Decode handle named and numeric entities?', a: 'Yes. It decodes named entities such as &amp; and &nbsp; and numeric ones such as &#169; and &#x1F600;, using the browser\'s HTML parser.' },
        { q: 'Is my text uploaded?', a: 'No. Encoding and decoding run locally in your browser and nothing is uploaded.' },
    ],
};
