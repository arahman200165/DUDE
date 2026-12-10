import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Slug Generator: Turn Titles into URL Slugs',
    description: 'Convert a title into a clean URL slug with hyphen or underscore separators, optional stopword removal and a max length. Runs locally in your browser.',
    intro: 'Turn a title or phrase into a lowercase, URL-friendly slug. Accented characters are transliterated, and you can pick the separator, drop common stopwords and cap the length. It runs locally in your browser.',
    steps: [
        'Type or paste a title into the Input box.',
        'Choose a Separator: hyphen or underscore.',
        'Optionally set Max length, and tick Remove stopwords to drop words like a, the and of.',
        'Copy the generated slug with the Copy button.',
    ],
    faq: [
        { q: 'What is a URL slug?', a: 'A slug is the readable part of a URL that identifies a page, such as my-first-post. It is usually lowercase, with words joined by hyphens.' },
        { q: 'Does it handle accented characters?', a: 'Yes. The slug library transliterates characters such as accented letters to plain ASCII equivalents before building the slug.' },
        { q: 'How does max length work?', a: 'The slug is shortened to the limit, cutting at a separator where possible so a word is not chopped in half.' },
    ],
};
