import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'chmod Calculator: Octal and Symbolic Permissions',
    description: 'Convert Unix file permissions between octal (755) and symbolic (rwxr-xr-x) notation using checkboxes, with setuid, setgid and sticky bits.',
    intro: 'Set Unix permissions with a grid of owner, group and other checkboxes, or type an octal or symbolic value and see the other form update. It also supports the setuid, setgid and sticky bits. It runs locally in your browser; nothing is uploaded.',
    steps: [
        'Type an octal value such as 755 or 4755 in the Octal field.',
        'Or type a 9-character symbolic string such as rwxr-xr-x in the Symbolic field.',
        'Or tick the read, write and execute boxes for owner, group and other.',
        'Tick setuid, setgid or sticky if you need a special bit, and read the other notation.',
    ],
    faq: [
        { q: 'What does chmod 755 mean?', a: 'The owner can read, write and execute, while group and others can read and execute. In symbolic form this is rwxr-xr-x.' },
        { q: 'How many digits can I enter?', a: 'Three or four octal digits (0 to 7). A fourth leading digit sets setuid, setgid and sticky.' },
        { q: 'What do setuid, setgid and sticky do?', a: 'They are special permission bits that appear as s or t in the symbolic string. Tick the matching box to set them and see the resulting octal value.' },
    ],
};
