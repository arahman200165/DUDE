import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'Random Password and Passphrase Generator',
    description: 'Generate a random password with chosen length and character sets, or a diceware-style passphrase from the EFF word list, locally in your browser.',
    intro: 'Creates a random password or a diceware-style passphrase using the browser\'s cryptographically secure random generator. Generated locally in your browser; nothing is uploaded or stored by the tool.',
    steps: [
        'Choose Password or Passphrase mode.',
        'For a password, set the length (1 to 256) and tick Uppercase, Lowercase, Digits, Symbols and optionally Exclude ambiguous.',
        'For a passphrase, set the number of words (1 to 20), a separator, and whether to capitalize words or append a digit.',
        'Click Generate, then copy the result.',
    ],
    faq: [
        { q: 'Is the generated password truly random?', a: 'It is drawn from the browser\'s cryptographically secure random generator, with rejection sampling so every character or word is equally likely.' },
        { q: 'Where does the passphrase word list come from?', a: 'Passphrases pick words from the EFF long word list of 7,776 entries. The tool shows an approximate entropy in bits for the chosen word count.' },
        { q: 'What does Exclude ambiguous do?', a: 'It removes look-alike characters (0, O, o, l, 1 and I) from the password character set so the result is easier to read and type.' },
        { q: 'Is my password sent anywhere?', a: 'No. Generation happens locally in your browser and nothing is uploaded.' },
    ],
};
