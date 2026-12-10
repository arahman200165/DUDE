import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Markdown Preview: Live Editor with HTML Output',
    description: 'Write Markdown and see a live, sanitized HTML preview side by side. Pick a style preset, add custom CSS, save .md or .html. Runs locally in your browser.',
    intro: 'Write Markdown on the left and see the rendered result on the right as you type. Raw HTML in the source is escaped and the output is sanitized, so previews are safe. You can switch style presets, add custom CSS and save the Markdown or the HTML. It runs locally in your browser.',
    steps: [
        'Type or paste Markdown into the left pane, or use Open to load a .md, .markdown or .mdown file.',
        'Watch the preview update on the right; drag the divider to resize the panes.',
        'Choose a Style: Default, GitHub-like, Compact or Serif document.',
        'Optionally open Custom CSS and add your own rules; the preview then renders in a sandboxed frame.',
        'Use Copy source, Save .md or Save HTML to take your work with you.',
    ],
    faq: [
        { q: 'Is the HTML preview safe?', a: 'The renderer escapes any raw HTML written in the Markdown instead of passing it through, and the generated HTML is also run through a sanitizer, so scripts and javascript: links do not make it into the preview.' },
        { q: 'Can I save the rendered HTML?', a: 'Yes. Use Save HTML to download the rendered markup, or Save .md to download the Markdown source. Copy source copies the Markdown to your clipboard.' },
        { q: 'Can I change how the preview looks?', a: 'Yes. Four style presets are built in, and the Custom CSS box lets you add your own rules, for example targeting .markdown-body. With custom CSS the preview is shown in a sandboxed frame.' },
        { q: 'Is my Markdown uploaded anywhere?', a: 'No. Rendering runs locally in your browser and nothing is uploaded.' },
    ],
};
