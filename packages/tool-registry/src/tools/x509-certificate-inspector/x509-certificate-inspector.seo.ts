import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'X.509 Certificate Decoder and Inspector',
    description: 'Paste a PEM certificate or load a .pem, .crt, .cer or .der file to view subject, issuer, validity, SANs, extensions and fingerprints. Runs in your browser.',
    intro: 'Decode an X.509 certificate to see its subject, issuer, validity dates, serial number, subject alternative names, key usage and SHA-1 and SHA-256 fingerprints. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Choose Paste and enter a PEM certificate, or hex-encoded DER bytes.',
        'Or choose File and drop a .pem, .crt, .cer or .der file.',
        'Check the Overview tab for validity status, serial number, signature algorithm, subject and issuer.',
        'Open Subject Alt Names, Extensions or Fingerprints for more detail, and copy a fingerprint if needed.',
    ],
    faq: [
        { q: 'How do I check when a certificate expires?', a: 'Paste the certificate and open the Overview tab. It shows Not before and Not after dates and whether the certificate is currently valid, expired or not yet valid.' },
        { q: 'Which certificate formats can I use?', a: 'PEM text, hex-encoded DER bytes, or an uploaded .pem, .crt, .cer or .der file.' },
        { q: 'Does it verify the certificate chain?', a: 'No. It decodes and displays the fields of the certificate you give it. It does not check trust or revocation.' },
    ],
};
