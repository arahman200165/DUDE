import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'JWT Decoder and Debugger',
    description: 'Decode a JSON Web Token to read its header, payload and expiry. It does not verify signatures. Runs locally in your browser and nothing is uploaded.',
    intro: 'Paste a JWT to see its decoded header and payload, plus whether the exp claim has passed. It only decodes: it does not verify the signature, so a decoded token is not proof it is genuine. Decoding happens in your browser and nothing you paste is saved.',
    steps: [
        'Paste the full token (header.payload.signature) into the input box.',
        'Check the expiry banner, which shows Expired, Valid until, or that no exp claim is present.',
        'Read the decoded Header and Payload JSON, along with the issued-at and not-before times if the token has them.',
        'Use Clear to remove the token when you are done.',
    ],
    faq: [
        { q: 'Does this verify the JWT signature?', a: 'No. It decodes the header and payload only and shows the signature segment as-is. Decoding a token does not show that it is authentic or untampered.' },
        { q: 'Is it safe to paste a token here?', a: 'Decoding runs locally in your browser and nothing is sent to a server or saved. Still, treat live tokens as secrets and prefer expired or test tokens.' },
        { q: 'Why does my token fail to decode?', a: 'A JWT needs three dot-separated segments, and the header and payload must be valid Base64url-encoded JSON. The error message says which part failed.' },
        { q: 'Can I see when a JWT expires?', a: 'Yes. If the payload has an exp claim, the tool shows the expiry time in ISO format and whether the token has already expired. It also shows iat and nbf when present.' },
    ],
};
