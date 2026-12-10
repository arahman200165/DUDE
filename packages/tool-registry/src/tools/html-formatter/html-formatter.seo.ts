import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'HTML Formatter and Minifier',
    description: 'Pretty-print or minify HTML from the parsed DOM, keeping pre, textarea, script and style content intact. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste HTML to get a cleanly indented version, or minify it to cut whitespace. The tool works from the parsed document, and content inside pre, textarea, script and style elements is kept as written. It runs locally in your browser.',
    steps: [
        'Paste HTML into the left box, drop a file onto it, or use Open to load an .html or .htm file.',
        'Choose Pretty-print or Minify.',
        'Read the result in the right-hand panel.',
        'Click Copy, or use Save to download the output.',
    ],
    faq: [
        { q: 'Will formatting change my script or style content?', a: 'No. Content inside script and style elements is kept verbatim, and whitespace inside pre and textarea is preserved. Other whitespace between elements may be collapsed.' },
        { q: 'How does the formatter handle broken HTML?', a: 'The input is parsed by the browser\'s HTML parser, which fixes unclosed or misnested tags the way a browser would. The output reflects that parsed structure, so it may differ from your original markup.' },
        { q: 'Is my HTML uploaded anywhere?', a: 'No. Formatting runs locally in your browser and nothing is uploaded.' },
    ],
};
