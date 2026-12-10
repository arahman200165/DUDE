import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Timezone Converter for Any IANA Time Zone',
    description: 'Convert a date and time from one IANA timezone to several others at once, with UTC offsets and DST status. Runs locally in your browser.',
    intro: 'Pick a date, a time and a source timezone, then add as many target zones as you need. You get the local time, UTC offset and whether daylight saving applies in each zone. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Enter the date and time, or click Use current moment.',
        'Choose the source timezone from the list of IANA zones.',
        'Select a zone under Add a target timezone and click Add. Repeat for each zone you need.',
        'Read the table of local time, UTC offset and DST status for every target zone.',
        'Remove a zone with the x next to its name.',
    ],
    faq: [
        { q: 'How do I convert a time between time zones?', a: 'Enter the date and time, choose the zone it is in, then add the zones you want to compare. The table shows the equivalent local time in each one.' },
        { q: 'Does it handle daylight saving time?', a: 'Yes. Offsets come from the IANA timezone data built into your browser, and the DST column shows whether daylight saving applies in each zone at that moment.' },
        { q: 'Which time zones are available?', a: 'The IANA zone names your browser reports (such as Europe/London or America/New_York), plus UTC.' },
    ],
};
