/**
 * How a pdf.js failure reaches the reader (32-SS4, Milestone 977, PD-225): a closed set of kinds with fixed sentences, never the library's own message (a hostile file chooses those).
 */
export type PdfErrorKind = 'password' | 'invalid' | 'missing' | 'too-large' | 'cancelled' | 'unexpected';

export interface PdfViewerError {
  readonly kind: PdfErrorKind;
  /** A fixed sentence for the reader. */
  readonly message: string;
}

export const PDF_ERROR_MESSAGES: Readonly<Record<PdfErrorKind, string>> = {
  password: 'This PDF is password-protected; remove the password first.',
  invalid: 'This file is not a PDF the viewer can read: it is damaged or not a PDF. It can still be downloaded.',
  missing: 'The PDF could not be found.',
  'too-large': 'This PDF is too large to open in the viewer. It can still be downloaded.',
  cancelled: 'Loading the PDF was cancelled.',
  unexpected: 'The PDF could not be shown. It can still be downloaded.',
};

export const pdfError = (kind: PdfErrorKind): PdfViewerError => ({ kind, message: PDF_ERROR_MESSAGES[kind] });

/** Maps whatever pdf.js (or the host) threw to a closed kind, by exception name (pdf.js sets `name` on each of its exceptions). */
export function mapPdfError(error: unknown): PdfViewerError {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : '';
  switch (name) {
    case 'PasswordException':
      return pdfError('password');
    case 'InvalidPDFException':
    case 'FormatError':
    case 'XRefParseException':
      return pdfError('invalid');
    case 'MissingPDFException':
    case 'ResponseException':
    case 'UnexpectedResponseException':
      return pdfError('missing');
    case 'AbortException':
    case 'RenderingCancelledException':
      return pdfError('cancelled');
    default:
      return pdfError('unexpected');
  }
}

/** True for a failure that only means "that render or load was cancelled" (a zoom change, a destroy): never shown. */
export const isCancellation = (error: unknown): boolean => mapPdfError(error).kind === 'cancelled';
