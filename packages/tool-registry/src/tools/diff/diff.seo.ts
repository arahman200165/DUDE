import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Text Diff Checker - Compare Two Texts Line by Line',
    description: 'Compare two blocks of text and see added, removed and unchanged lines with counts. Runs locally in your browser, so nothing is uploaded.',
    intro: 'Paste an original and a changed version side by side to see which lines were added, removed or left alone. The comparison is line by line, and it runs locally in your browser with nothing uploaded.',
    steps: [
        'Paste the original text in the left pane and the changed text in the right pane, or use Open left and Open right to load files.',
        'Press Diff to compare them.',
        'Read the result: added lines are prefixed with a plus, removed lines with a minus, and unchanged lines are shown as context.',
        'Check the summary for the counts of added, removed and unchanged lines, or press Clear to start over.',
    ],
    faq: [
        { q: 'How does the diff compare text?', a: 'It compares whole lines. Each line is marked as added, removed or unchanged, and a summary gives the totals. It does not highlight changes inside a line.' },
        { q: 'Can I compare two files?', a: 'Yes. Use Open left and Open right to load a text file into each side, or drag a file onto a pane, then press Diff.' },
        { q: 'Is my text uploaded?', a: 'No. The comparison runs locally in your browser, and nothing is sent to a server.' },
    ],
};
