import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Case Converter for camelCase, snake_case and More',
    description: 'Convert text between camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, Title Case, Sentence case, dot.case and path/case.',
    intro: 'Converts text or identifiers between 10 case styles, including camelCase, snake_case, kebab-case and Title Case. It splits input on spaces, separators and case changes, so you can paste an identifier in any style. Runs locally in your browser.',
    steps: [
        'Type or paste your text into the Input box.',
        'Choose a style from the Style menu, for example camelCase or snake_case.',
        'Read the converted text in the Output box as you type.',
        'Click Copy to copy the output, or Clear to start over.',
    ],
    faq: [
        { q: 'Which case styles are supported?', a: 'camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, Title Case, Sentence case, dot.case, path/case and aLtErNaTiNg cAsE.' },
        { q: 'Can I convert from camelCase or snake_case to another style?', a: 'Yes. The input is split on spaces, hyphens, underscores, dots, slashes and lower-to-upper case changes, so fooBar, foo_bar and foo-bar all become the same words.' },
        { q: 'Is my text uploaded?', a: 'No. Conversion runs locally in your browser and nothing is uploaded.' },
    ],
};
