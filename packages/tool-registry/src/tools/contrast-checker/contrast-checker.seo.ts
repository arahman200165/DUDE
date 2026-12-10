import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Contrast Checker for WCAG AA and AAA',
    description: 'Check the contrast ratio between a text and background color and see WCAG AA and AAA pass or fail for normal text, large text and UI. Runs in your browser.',
    intro: 'Pick a foreground and background color to get the WCAG contrast ratio and a live text sample. It reports AA and AAA results for normal and large text, plus UI components. It runs locally in your browser.',
    steps: [
        'Choose a Foreground color with the picker or type a color value.',
        'Choose a Background color the same way.',
        'Read the contrast ratio shown under the live text preview.',
        'Check the AA, AAA and UI Components badges for pass or fail.',
    ],
    faq: [
        { q: 'What contrast ratio does WCAG AA require?', a: 'AA requires at least 4.5:1 for normal text and 3:1 for large text. This tool also checks 3:1 for UI components (WCAG 1.4.11).' },
        { q: 'What contrast ratio does WCAG AAA require?', a: 'AAA requires at least 7:1 for normal text and 4.5:1 for large text.' },
        { q: 'Does the order of the two colors matter?', a: 'No. The contrast ratio is the same whichever color is the foreground.' },
    ],
};
