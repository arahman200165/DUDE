import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'CSS Gradient Generator with Live Preview',
    description: 'Build linear, radial or conic CSS gradients from editable color stops, see a live preview and copy the background CSS. Runs locally in your browser.',
    intro: 'Design a CSS gradient by choosing its type, angle or shape, and editing color stops. A live preview updates as you change values, and you copy ready-to-paste CSS. It runs locally in your browser.',
    steps: [
        'Pick Linear, Radial or Conic from the type menu.',
        'Set the Angle for linear or conic gradients, or Circle or Ellipse for radial ones.',
        'Edit each color stop\'s color and position, and use Add stop or Remove to change the stop list.',
        'Copy the generated background declaration with the copy button.',
    ],
    faq: [
        { q: 'Which gradient types are supported?', a: 'Linear, radial and conic gradients, each built from color stops that you can add, remove and position from 0 to 100 percent.' },
        { q: 'What do I get when I copy the result?', a: 'A CSS declaration such as background: linear-gradient(...); that you can paste into a stylesheet.' },
        { q: 'Can I set an angle?', a: 'Yes, for linear and conic gradients the Angle field sets the direction in degrees.' },
    ],
};
