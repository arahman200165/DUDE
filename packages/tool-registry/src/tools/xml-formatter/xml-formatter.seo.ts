import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'XML Formatter, Validator and Minifier',
    description: 'Pretty-print, minify or validate XML with 2-space, 4-space or tab indents. Errors show line and column. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste XML to format it with your choice of indentation, minify it into a compact form, or just check that it is well-formed. Errors are reported with a line and column number. It runs locally in your browser, and large inputs can be processed in a background worker.',
    steps: [
        'Paste XML into the input box, drop a file onto it, or use Open to load an .xml file.',
        'Choose a mode: Format, Minify or Validate.',
        'In Format mode, set Indent to 2 spaces, 4 spaces or Tab.',
        'Read the result in the Output box, then Copy it or use Save to download it.',
        'If the XML is invalid, the error message shows the line and column to fix.',
    ],
    faq: [
        { q: 'How do I validate XML?', a: 'Choose Validate mode and paste your XML. If it is well-formed you get the input back unchanged; if not, you get an error message with the line and column. Format and Minify run the same check first.' },
        { q: 'Does it check XML against an XSD or DTD?', a: 'No. It checks that the XML is well-formed, meaning correct syntax and matching tags. It does not validate against a schema.' },
        { q: 'Can I choose tabs instead of spaces?', a: 'Yes. In Format mode the Indent option offers 2 spaces, 4 spaces or Tab.' },
        { q: 'Is my XML uploaded anywhere?', a: 'No. Formatting and validation run locally in your browser and nothing is uploaded.' },
    ],
};
