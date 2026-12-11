/**
 * Handwriting recognition: the portable data shapes and the engine interface (32-SS4, Milestone 973, PD-224). No Yjs and no host globals here, so the Hub, the web editor, the Android
 * WebView bridge and the Windows renderer all speak the same types.
 *
 * Three things are defined:
 *  - the **record** (`InkRecognitionRecord`): what is stored with an ink container in the note's own `Y.Doc` (the Yjs side is `savesphere-doc/src/ink-recognition.ts`);
 *  - the **engine interface** (`InkRecognizer`): what the Windows helper (Part B), ML Kit (Part C) and the Hub fallback job (Part D) implement. It takes the strokes of one container
 *    as plain columns in container coordinates and returns lines of text, optionally with the stroke IDs each line covers;
 *  - the **result sanitizer** (`sanitizeRecognizedInk`): bounds and cleans whatever an engine returns before it is written into a document, so no engine can bloat a note.
 */

/** The one recognition language of 32-SS4 (PD-229). A record of another language is still read, but never produced. */
export const RECOGNITION_LANGUAGE = 'en';

/** Where a record was produced: on the owner's device (`device`) or by the Hub's fallback job (`hub`). */
export const RECOGNITION_SOURCES = ['device', 'hub'] as const;
export type RecognitionSource = (typeof RECOGNITION_SOURCES)[number];

/** Bounds on a record, enforced when it is written and when it is read back from a document that any replica may have written. */
export const RECOGNITION_LIMITS = {
  maxLines: 200,
  maxLineChars: 1_000,
  /** Characters over all lines of one container (the passage text is the lines joined with a newline). */
  maxTotalChars: 16_000,
  maxStrokeIdsPerLine: 4_000,
  maxStrokeIdChars: 64,
  maxEngineChars: 64,
  maxEngineVersionChars: 64,
} as const;

/** One recognized line of handwriting. `strokeIds` names the strokes the line covers; it is empty when the engine cannot say. */
export interface RecognitionLine {
  text: string;
  strokeIds: string[];
}

/**
 * The recognition record of one ink container. It is owner content: it syncs and merges like the strokes, and every replica indexes it offline (PD-224).
 * A record is **stale** when `strokeHash` no longer equals the hash of the container's current strokes.
 */
export interface InkRecognitionRecord {
  lines: RecognitionLine[];
  /** The engine's id (`windows-ink-recognizer`, `mlkit-digital-ink`, `tesseract`, ...). */
  engine: string;
  engineVersion: string;
  /** `RECOGNITION_LANGUAGE` today. */
  language: string;
  /** `inkStrokeSetHash` of the strokes the record covers: 16 lowercase hex digits (64-bit FNV-1a; not cryptographic). */
  strokeHash: string;
  /** Milliseconds since the epoch, from the writer's clock. */
  recognizedAt: number;
  /** 0 to 1, when the engine reports one. */
  confidence?: number;
  source: RecognitionSource;
}

/** One stroke as an engine receives it: plain columns in **container coordinates** (the stroke's own transform is already applied). */
export interface RecognitionStroke {
  id: string;
  x: number[];
  y: number[];
  /** Milliseconds since this stroke's first sample (integers, never decreasing). */
  t: number[];
  /** 0 to 1. */
  pressure: number[];
  /** Absolute start time of the stroke in milliseconds (the writing session's clock); strokes are ordered by it. */
  startTime: number;
}

/** What `InkRecognizer.recognize` receives: every stroke of one container in drawing order, and the size of the writing area (engines need it for line layout). */
export interface DecodedStrokeSet {
  strokes: RecognitionStroke[];
  /** Writing-area size in container units (1 unit is one CSS pixel at 100 %). */
  width: number;
  height: number;
}

/** What `InkRecognizer.available()` answers. Only `ready` lets the scheduler run the engine. */
export const RECOGNIZER_AVAILABILITIES = ['ready', 'needs-consent', 'downloading', 'unavailable'] as const;
export type InkRecognizerAvailability = (typeof RECOGNIZER_AVAILABILITIES)[number];

/** A line as an engine returns it. `strokeIds` may be absent; IDs that are not in the input are dropped by `sanitizeRecognizedInk`. */
export interface RecognizedLine {
  text: string;
  strokeIds?: readonly string[];
}

export interface RecognizedInk {
  lines: readonly RecognizedLine[];
  /** 0 to 1. */
  confidence?: number;
}

/**
 * A handwriting recognition engine. The editor's `InkRecognitionScheduler` (savesphere-editor), the Hub's `ink.recognize` job (Part D) and the Android bridge adapter (Part C) all drive this
 * one interface, so an engine is written once.
 *
 * Contract:
 *  - `id` is stable and goes into the record's `engine` field; `version` is the engine build or model version; `language` is `RECOGNITION_LANGUAGE`.
 *  - `source` says where the engine runs; the default is `device`. The Hub's engines say `hub`.
 *  - `available()` never throws and answers quickly; it is asked before every run.
 *  - `recognize` honours `signal` (rejects with an `AbortError` or resolves; the caller ignores the result of an aborted run). It never receives an empty stroke set.
 *  - A failure is a rejection; the scheduler backs off. "I read nothing" is a resolve with `lines: []`, which is a valid, fresh (and empty) record.
 */
export interface InkRecognizer {
  readonly id: string;
  readonly version: string;
  readonly language: string;
  readonly source?: RecognitionSource;
  available(): Promise<InkRecognizerAvailability>;
  recognize(strokes: DecodedStrokeSet, signal: AbortSignal): Promise<RecognizedInk>;
}

/** The searchable text of a record: its lines joined with a newline (what the `ink` passage carries). */
export function recognitionText(lines: readonly RecognitionLine[]): string {
  return lines.map((line) => line.text).join('\n');
}

function cleanText(value: string): string {
  return value.normalize('NFC').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Clean an engine's answer into record lines: NFC, control characters and runs of whitespace collapsed to one space, empty lines dropped, stroke IDs kept only when they name a stroke of the
 * input (and de-duplicated), and every bound of `RECOGNITION_LIMITS` applied (a line is cut, lines past the total are dropped). `confidence` is clamped to 0..1 and omitted when it is not a number.
 */
export function sanitizeRecognizedInk(result: RecognizedInk, knownStrokeIds?: ReadonlySet<string>): { lines: RecognitionLine[]; confidence?: number } {
  const lines: RecognitionLine[] = [];
  let total = 0;
  for (const raw of result.lines) {
    if (lines.length >= RECOGNITION_LIMITS.maxLines) break;
    let text = typeof raw.text === 'string' ? cleanText(raw.text) : '';
    if (text.length === 0) continue;
    if (text.length > RECOGNITION_LIMITS.maxLineChars) text = text.slice(0, RECOGNITION_LIMITS.maxLineChars).trimEnd();
    const room = RECOGNITION_LIMITS.maxTotalChars - total - (lines.length > 0 ? 1 : 0);
    if (room <= 0) break;
    if (text.length > room) text = text.slice(0, room).trimEnd();
    if (text.length === 0) break;
    total += text.length + (lines.length > 0 ? 1 : 0);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const id of raw.strokeIds ?? []) {
      if (ids.length >= RECOGNITION_LIMITS.maxStrokeIdsPerLine) break;
      if (typeof id !== 'string' || id.length === 0 || id.length > RECOGNITION_LIMITS.maxStrokeIdChars || seen.has(id)) continue;
      if (knownStrokeIds && !knownStrokeIds.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    lines.push({ text, strokeIds: ids });
  }
  const confidence = typeof result.confidence === 'number' && Number.isFinite(result.confidence) ? Math.min(1, Math.max(0, result.confidence)) : undefined;
  return confidence === undefined ? { lines } : { lines, confidence };
}
