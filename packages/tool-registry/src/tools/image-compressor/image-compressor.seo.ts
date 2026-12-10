import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Image Compressor for JPEG, WebP and PNG',
    description: 'Compress an image to WebP, JPEG or PNG with adjustable quality and see before and after file size. Runs locally in your browser; the image is not uploaded.',
    intro: 'Drop in an image, choose WebP, JPEG or PNG, set the quality and compare file sizes before downloading. Compression uses your browser\'s canvas encoder, so the image stays on your device and is never uploaded.',
    steps: [
        'Drop an image onto the box, or click to browse for one.',
        'Choose an output format: WebP, JPEG or PNG (lossless).',
        'For WebP and JPEG, set the Quality slider from 1 to 100.',
        'Click Compress, compare the sizes and saved percentage, then click Download.',
    ],
    faq: [
        { q: 'Is my image uploaded anywhere?', a: 'No. The image is decoded and re-encoded in your browser using a canvas, and the result is downloaded straight from your device.' },
        { q: 'Why can the new file be larger?', a: 'Re-encoding does not always shrink a file, especially for already optimized images or PNG output. The tool shows the size change so you can see if it helped.' },
        { q: 'Does the quality slider apply to PNG?', a: 'No. PNG output is lossless, so the Quality slider is only shown for WebP and JPEG.' },
    ],
};
