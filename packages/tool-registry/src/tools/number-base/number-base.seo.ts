import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Number Base Converter: Binary, Octal, Decimal, Hex',
    description: 'Convert whole numbers between binary, octal, decimal and hex, or any base from 2 to 36, with large integers supported. Runs locally in your browser.',
    intro: 'Type a whole number in binary, octal, decimal or hex and see it in the others at once. A custom converter handles any base from 2 to 36, and values use arbitrary-precision integers. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Type a value into the Binary, Octal, Decimal or Hex field and press Enter or click away.',
        'Read the converted values in the other fields and use Copy to copy one.',
        'For other bases, set From base and To base (2 to 36) under Custom base-to-base.',
        'Enter the value in the from base to see the result.',
    ],
    faq: [
        { q: 'How do I convert decimal to binary?', a: 'Enter the number in the Decimal field and the Binary field updates with the result. Use Copy to take the value.' },
        { q: 'Which bases are supported?', a: 'Any base from 2 to 36. Digits above 9 are written as letters a to z.' },
        { q: 'Can it convert very large numbers?', a: 'Yes. It uses arbitrary-precision integers, so values are not limited to 64 bits. It handles whole numbers only, not fractions.' },
    ],
};
