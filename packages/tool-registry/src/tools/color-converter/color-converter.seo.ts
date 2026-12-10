import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Color Converter: HEX, RGB, HSL, HSV, CMYK and More',
    description: 'Convert a color between HEX, RGB, HSL, HSV, CMYK, LAB, LCH, HWB, OKLAB, OKLCH and the closest CSS name. Runs locally in your browser; nothing is uploaded.',
    intro: 'Enter a color in almost any common format and see it in HEX, RGB, HSL, HSV, CMYK, LAB, LCH, HWB, OKLAB and OKLCH, plus the closest CSS color name. A swatch shows the color, and each value has a Copy button. It runs locally in your browser.',
    steps: [
        'Type or paste a color such as #3b82f6, rgb(59,130,246), hsl(217,91%,60%) or royalblue.',
        'Check the swatch next to the input to confirm it is the color you meant.',
        'Read the converted values in the list: HEX, RGB, HSL, HSV, CMYK, LAB, LCH, HWB, OKLAB, OKLCH and Closest name.',
        'Click Copy on the row you need.',
    ],
    faq: [
        { q: 'Which color formats can I enter?', a: 'HEX, rgb(), hsl() and named CSS colors, as in the placeholder example. Anything the color parser does not recognize shows an error instead of a result.' },
        { q: 'How do I convert HEX to RGB or HSL?', a: 'Paste the hex value, for example #3b82f6. The rgb() and hsl() strings appear in the list below, ready to copy into your CSS.' },
        { q: 'What does Closest name mean?', a: 'It is the nearest named CSS color to your input. Unless your color matches a named color exactly, the name is only an approximation.' },
        { q: 'Is my color data sent anywhere?', a: 'No. Conversion runs locally in your browser and nothing is uploaded.' },
    ],
};
