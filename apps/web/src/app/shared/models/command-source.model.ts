import { InjectionToken } from '@angular/core';
import { ToolCategory } from "@dude-devtools/shared-types/shared/models/tool-category.model";

/** Declared palette actions. Sources may read signals when commands() is called. */
export type CommandKind = 'tool' | 'navigation' | 'pipeline' | 'workspace' | 'project' | 'native' | 'recent' | 'preference' | 'savesphere';

export interface PaletteCommand {
  readonly id: string;
  readonly kind: CommandKind;
  readonly title: string;
  readonly description?: string;
  readonly keywords?: readonly string[];
  /** Only tool commands have a tool category and optional Quick Run affordance. */
  readonly category?: ToolCategory;
  readonly toolId?: string;
  /** Leads to a desktop-only feature. The palette badges it on the web (Phase 26 Item 7). */
  readonly desktopOnly?: boolean;
  readonly execute: () => void | Promise<void>;
}

export interface CommandSource {
  commands(): readonly PaletteCommand[];
  /**
   * Optional asynchronous results for the text typed in the palette (a source whose matches live behind a network or worker call, so `commands()` stays
   * synchronous for every consumer). Called by the palette's `AsyncCommandSearch` only after a pause in typing, never for a blank query. The answer is shown
   * as-is (the source did the matching, so the palette does not re-filter it). `signal` aborts when a newer query supersedes this one or the palette closes:
   * honour it where the underlying call can be cancelled, otherwise just return; a late answer is dropped either way. A rejection counts as no results.
   */
  searchCommands?(query: string, signal: AbortSignal): Promise<readonly PaletteCommand[]>;
}

/** Register each source with `{ provide: COMMAND_SOURCE, useExisting: Source, multi: true }`. */
export const COMMAND_SOURCE = new InjectionToken<readonly CommandSource[]>('COMMAND_SOURCE');
