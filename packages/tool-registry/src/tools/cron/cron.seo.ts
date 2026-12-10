import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Cron Expression Parser and Next Run Calculator',
    description: 'Turn a cron expression into plain English and preview the next or previous run times in local time or UTC. Runs locally in your browser.',
    intro: 'Paste a cron expression and read what it means in plain English, then check the next or previous run times before you deploy it. It accepts @-macros such as @daily and 6-field expressions with seconds, and runs locally in your browser.',
    steps: [
        'Type or paste a cron expression such as */15 * * * * or @daily, or click one of the example buttons.',
        'Read the plain-English description shown under the input.',
        'Choose how many runs to show (5, 10, 20 or 25) and switch between Next runs and Previous runs.',
        'Pick Local time or UTC under Display, then use Copy next to any run time.',
    ],
    faq: [
        { q: 'How do I read a cron expression?', a: 'A standard cron expression has five fields: minute, hour, day of month, month and day of week. This tool writes the schedule out in plain English and lists upcoming run times so you can confirm it matches what you intended.' },
        { q: 'Does it support seconds and @daily style macros?', a: 'Yes. Six-field expressions with a leading seconds field and macros such as @daily are passed straight to the parser, so you can paste them as they appear in your scheduler config.' },
        { q: 'Are run times shown in my time zone or UTC?', a: 'Either. The Display option switches between your local time zone and UTC. UTC times are shown in ISO 8601 form, local times use your browser\'s date format.' },
        { q: 'Is my cron expression sent anywhere?', a: 'No. Parsing and the run-time preview happen locally in your browser, and nothing is uploaded.' },
    ],
};
