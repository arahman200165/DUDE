import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'QR Code Generator for URL, Wi-Fi, Contact and TOTP',
    description: 'Create a QR code for a URL or text, a Wi-Fi network, a contact card or a TOTP secret, choose error correction, and download it as a PNG.',
    intro: 'Builds a QR code from a URL or text, Wi-Fi network details, a contact card or a TOTP secret, with four error correction levels and PNG download. Runs locally in your browser; nothing is uploaded.',
    steps: [
        'Pick a type: URL / Text, Wi-Fi, Contact or TOTP.',
        'Fill in the fields, such as the SSID, security type and password for Wi-Fi, or the name, phone, email and organization for a contact.',
        'Choose an error correction level: Low, Medium, Quartile or High.',
        'Check the preview, then click Download PNG.',
    ],
    faq: [
        { q: 'What can the QR code contain?', a: 'A URL or any text, a Wi-Fi network (WPA/WPA2, WEP or open, optionally hidden), a contact card with name, phone, email and organization, or an otpauth TOTP secret with issuer and account name.' },
        { q: 'Which error correction level should I use?', a: 'Higher levels (Q or H) tolerate more damage to the printed code but produce a denser pattern. Low (L) gives the simplest code. Medium (M) is a middle ground.' },
        { q: 'Is my Wi-Fi password or TOTP secret uploaded?', a: 'No. The code is generated locally in your browser and nothing is uploaded.' },
        { q: 'What file format do I get?', a: 'A PNG image, generated at 320 pixels wide, which you save with the Download PNG button.' },
    ],
};
