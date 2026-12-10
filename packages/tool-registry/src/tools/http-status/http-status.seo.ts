import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'HTTP Status Codes Reference and Search',
    description: 'Search a reference of HTTP status codes by number, name or description, grouped from 1xx to 5xx. Free, no sign-up, and it runs locally in your browser.',
    intro: 'A searchable list of HTTP status codes, grouped into informational, success, redirection, client error and server error classes. Type a code or a keyword and copy the result. Useful when debugging APIs and web servers.',
    steps: [
        'Type a code, name or part of a description into the search box.',
        'Scan the matching codes, grouped by class from 1xx to 5xx.',
        'Read the name and description for each code.',
        'Click the copy button to copy the code and name, or Clear to reset the search.',
    ],
    faq: [
        { q: 'What does a 404 status code mean?', a: '404 Not Found means the server could not find the requested resource. Search for 404 in the tool to see its description alongside related 4xx client error codes.' },
        { q: 'What is the difference between 301 and 302?', a: '301 is a permanent redirect and 302 is a temporary one. Search for either code to read the description and compare it with the other 3xx redirection codes.' },
        { q: 'How are the codes organised?', a: 'They are grouped by the first digit: 1xx informational, 2xx success, 3xx redirection, 4xx client error and 5xx server error.' },
    ],
};
