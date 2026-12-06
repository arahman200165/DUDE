import { signal } from '@angular/core';
import type { CommandSource, PaletteCommand } from '../../shared/models/command-source.model';

/** How long typing must pause before asynchronous sources are asked (one request per pause, not per key). */
export const ASYNC_COMMAND_DEBOUNCE_MS = 250;
/** A query shorter than this (after trimming) never reaches an asynchronous source. */
export const ASYNC_COMMAND_MIN_LENGTH = 2;

export interface AsyncCommandSearchOptions {
  readonly debounceMs?: number;
  readonly minLength?: number;
}

/**
 * The palette's asynchronous result path, generic over `CommandSource.searchCommands` (the first provider is SaveSphere; a later provider only implements the
 * method). `commands()` stays synchronous for every existing consumer: this object is a separate, optional layer that the palette feeds the query to.
 *
 * Per query: the previous request is cancelled (timer cleared, `AbortSignal` aborted, answers marked stale), a blank or too-short query clears the results,
 * and otherwise every provider is asked once typing pauses. Providers run in parallel and each one's answer appears as soon as it arrives, so a slow provider
 * never holds back a fast one. An answer that arrives after a newer query (or after `dispose`) is dropped, and a provider that throws or rejects contributes
 * nothing (the palette never shows an error for an optional extra). Nothing here stores or logs the query.
 */
export class AsyncCommandSearch {
  private readonly debounceMs: number;
  private readonly minLength: number;
  private readonly resultsState = signal<readonly PaletteCommand[]>([]);
  private readonly pendingState = signal(false);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private request = 0;

  /** The latest providers' commands for the current query, in provider order. Empty when there is no live query. */
  readonly results = this.resultsState.asReadonly();
  /** True from the moment a searchable query is typed until every provider has answered (or the query was superseded). */
  readonly pending = this.pendingState.asReadonly();

  constructor(private readonly sources: () => readonly CommandSource[], options: AsyncCommandSearchOptions = {}) {
    this.debounceMs = options.debounceMs ?? ASYNC_COMMAND_DEBOUNCE_MS;
    this.minLength = options.minLength ?? ASYNC_COMMAND_MIN_LENGTH;
  }

  /** Feed the palette's current text. Cancels whatever the previous text started. */
  setQuery(raw: string): void {
    this.cancel();
    const query = raw.trim();
    const searchable = this.sources().filter((source) => typeof source.searchCommands === 'function');
    if (query.length < this.minLength || searchable.length === 0) {
      this.resultsState.set([]);
      this.pendingState.set(false);
      return;
    }
    // Answers for the previous text must not stay on screen under the new one.
    this.resultsState.set([]);
    this.pendingState.set(true);
    const request = this.request;
    this.timer = setTimeout(() => this.run(request, query, searchable), this.debounceMs);
  }

  /** Cancels everything in flight and empties the results (the palette is closing). */
  dispose(): void {
    this.cancel();
    this.resultsState.set([]);
    this.pendingState.set(false);
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.request += 1;
  }

  private run(request: number, query: string, searchable: readonly CommandSource[]): void {
    const controller = new AbortController();
    this.controller = controller;
    const answers: (readonly PaletteCommand[])[] = searchable.map(() => []);
    let outstanding = searchable.length;
    searchable.forEach((source, index) => {
      void this.ask(source, query, controller.signal).then((commands) => {
        if (request !== this.request) return;
        answers[index] = commands;
        outstanding -= 1;
        this.resultsState.set(answers.flat());
        if (outstanding === 0) this.pendingState.set(false);
      });
    });
  }

  private async ask(source: CommandSource, query: string, signal: AbortSignal): Promise<readonly PaletteCommand[]> {
    try {
      return (await source.searchCommands?.(query, signal)) ?? [];
    } catch {
      return [];
    }
  }
}
