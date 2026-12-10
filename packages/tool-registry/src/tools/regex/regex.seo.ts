import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Regex Tester and Explainer',
    description: 'Test a regular expression against text, see matches and capture groups, get a plain-English explanation and try replace. Runs locally in your browser.',
    intro: 'Type a pattern and some test text to see every match with its position and capture groups, or switch to Replace to preview a substitution. It runs on the JavaScript regex engine locally in your browser, and nothing is uploaded.',
    steps: [
        'Enter your pattern between the slashes and tick the flags you need.',
        'Paste or type the test text into the Test text box.',
        'In Match mode press Test to list each match, its index and its named or numbered groups.',
        'Switch to Replace, enter a replacement such as $1 or $<name>, and press Replace to see and copy the output.',
        'Press Explain for a plain-English breakdown, and choose a Flavor to see how the pattern may differ in Python, Java, .NET or Go.',
    ],
    faq: [
        { q: 'Which regex engine does the tester use?', a: 'Matching uses the JavaScript regular expression engine built into your browser. The Flavor menu adds notes on how a pattern may behave in Python, Java, .NET or Go RE2, but it does not run those engines.' },
        { q: 'How do I see capture groups?', a: 'In Match mode each match lists its text, its position, and every capture group, shown by name for named groups or by number otherwise.' },
        { q: 'What replacement syntax is supported?', a: 'Replace mode supports $1 style group references, $<name> for named groups, $& for the whole match and $$ for a literal dollar sign.' },
        { q: 'Is my text uploaded?', a: 'No. Testing, explaining and replacing run locally in your browser. The optional AI explain and generate features are only available in the Windows desktop app.' },
    ],
};
