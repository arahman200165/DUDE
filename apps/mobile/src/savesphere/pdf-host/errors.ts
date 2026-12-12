import type { PdfBridgeError, PdfBridgeLayerError } from '@dude-devtools/savesphere/bridge/index';

/**
 * The calm sentences of the Android PDF viewer (32-SS4, Milestone 979): the same words as the web viewer (`PDF_ERROR_MESSAGES` of `savesphere-pdf`; apps/mobile may not import that package, so
 * `pdf-webview-bundle.spec.ts` of the editor package pins the two lists together). The page posts a closed error word, never the library's own text.
 */
export const PDF_ERROR_SENTENCES: Readonly<Record<Exclude<PdfBridgeError, 'range-failed' | 'bad-frame' | 'bad-version'>, string>> = {
  password: 'This PDF is password-protected; remove the password first.',
  invalid: 'This file is not a PDF the viewer can read: it is damaged or not a PDF. It can still be downloaded.',
  missing: 'The PDF could not be found.',
  'too-large': 'This PDF is too large to open in the viewer. It can still be downloaded.',
  cancelled: 'Loading the PDF was cancelled.',
  unexpected: 'The PDF could not be shown. It can still be downloaded.',
};

/** Words that come from the bridge or the byte path rather than from pdf.js. */
export const PDF_HOST_SENTENCES = {
  'range-failed': 'The PDF could not be read from this device. Close it and open it again.',
  'bad-frame': 'The PDF viewer sent something this app could not read. If it misbehaves, close it and open it again.',
  'bad-version': 'The PDF viewer in this build does not match the app. Update DUDE.',
  'render-process-gone': 'The PDF viewer stopped. Close it and open it again.',
  'asset-load-failed': 'The PDF viewer could not be loaded. It can still be downloaded.',
  'not-a-pdf': 'This attachment is not a PDF.',
  'not-on-device': 'This PDF is not on this device yet. It can be opened after the next sync.',
  'no-native': 'The PDF viewer is not available in this build. The file can still be downloaded.',
} as const;

export type PdfHostFailure = keyof typeof PDF_HOST_SENTENCES;

export function sentenceForError(code: PdfBridgeError): string {
  return code in PDF_ERROR_SENTENCES ? PDF_ERROR_SENTENCES[code as keyof typeof PDF_ERROR_SENTENCES] : PDF_HOST_SENTENCES[code as 'range-failed' | 'bad-frame' | 'bad-version'];
}

/** What the reader sees when the layer cannot be used. The PDF itself stays readable. */
export const LAYER_NOTES = {
  'needs-connection': 'Annotations need a connection the first time this PDF is opened. You can read it now.',
  'read-only': 'This PDF is read-only here, so annotations are off.',
  'init-failed': 'The annotations of this PDF could not be opened. You can still read it.',
  'apply-failed': 'A change to the annotations could not be applied. Close the PDF and open it again.',
  'update-too-large': 'That change is too large to save. It was not saved.',
  'doc-too-large': 'The annotations of this PDF have reached their size limit (4 MiB). The last change was not saved.',
  'save-failed': 'The last annotation could not be saved on this device. Annotations are paused; close the PDF and open it again.',
} as const;

export type LayerNoteCode = keyof typeof LAYER_NOTES;

export const layerNoteFor = (code: PdfBridgeLayerError): string => LAYER_NOTES[code];
