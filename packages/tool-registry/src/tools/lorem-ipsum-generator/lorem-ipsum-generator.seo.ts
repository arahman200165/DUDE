import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Lorem Ipsum Generator for Placeholder Text',
    description: 'Generate classic Lorem Ipsum or faker-based placeholder text as words, sentences or paragraphs, in plain text, an HTML list or a Markdown list.',
    intro: 'Generates classic Lorem Ipsum or placeholder text from the faker library, in words, sentences or paragraphs, as plain text, an HTML list or a Markdown list. Runs locally in your browser; nothing is uploaded.',
    steps: [
        'Choose Classic or Placeholder (faker) as the source.',
        'Select a unit: Words, Sentences or Paragraphs, and enter a count from 1 to 500.',
        'Pick an output format: Plain, HTML list or Markdown list.',
        'Click Copy to copy the output; with the faker source, click Regenerate for new text.',
    ],
    faq: [
        { q: 'What is the difference between Classic and Placeholder?', a: 'Classic repeats the standard Lorem Ipsum passage, so the same count always gives the same text. Placeholder uses faker to produce random Latin-style text, and Regenerate gives a new version.' },
        { q: 'Can I get the text as a list?', a: 'Yes. Choose HTML list for a ul with one li per item, or Markdown list for one dash-prefixed line per item.' },
        { q: 'How much text can I generate?', a: 'Up to 500 words, sentences or paragraphs at a time.' },
    ],
};
