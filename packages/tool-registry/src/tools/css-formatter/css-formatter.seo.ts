import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'CSS Formatter and Minifier',
    description: 'Pretty-print or minify CSS. It handles comments, strings and nested at-rules such as @media correctly. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste CSS to get readable, indented rules, or minify it to a compact form. Braces, semicolons and colons inside comments and quoted strings are left alone, and nested at-rules like @media are handled. It runs locally in your browser.',
    steps: [
        'Paste CSS into the left box, drop a file onto it, or use Open to load a .css file.',
        'Choose Pretty-print or Minify.',
        'Read the result in the right-hand panel.',
        'Click Copy, or use Save to download the output.',
    ],
    faq: [
        { q: 'Does the minifier break strings or comments?', a: 'No. Strings and comments are set aside before the CSS is reformatted and restored afterwards, so characters like braces or semicolons inside them are not treated as CSS syntax.' },
        { q: 'What errors does it report?', a: 'It reports problems it can detect, such as an unterminated comment (missing */). Other input is formatted as best it can, so this is not a full CSS validator.' },
        { q: 'Is my CSS uploaded anywhere?', a: 'No. Formatting runs locally in your browser and nothing is uploaded.' },
    ],
};
