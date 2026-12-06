/**
 * The `[[` wikilink picker's pure core (Milestone 872): trigger detection, the entry list and a small controller that debounces the host's async item
 * search, drops stale answers and runs keyboard choices. It knows no DOM, no ProseMirror and no Hub: the host supplies `searchItems` and `createNote`, and the
 * Tiptap extension (`wikilink-suggest.ts`) only feeds it the text before the caret and acts on what it chooses.
 */

/** Longest text after `[[` the picker follows (a longer one is a pasted sentence, not a title being looked up). */
export const PICKER_QUERY_MAX = 100;
/** Entries listed at most (the host should ask for about this many). */
export const PICKER_RESULT_MAX = 8;

export interface PickerItem {
  readonly id: string;
  readonly title: string;
}

export interface PickerTrigger {
  /** Offset in the text before the caret where `[[` starts. */
  readonly offset: number;
  readonly query: string;
}

/**
 * Finds an open `[[query` at the end of the text before the caret: `[[` followed by anything but brackets and line breaks. A closed link (`[[x]]`), a lone `[`, a third
 * `[` and a query over `PICKER_QUERY_MAX` characters are not triggers. The nearest `[[` wins.
 */
export function detectTrigger(textBefore: string): PickerTrigger | null {
  const open = textBefore.lastIndexOf('[[');
  if (open < 0) return null;
  const query = textBefore.slice(open + 2);
  if (query.length > PICKER_QUERY_MAX || /[[\]\n\r]/.test(query)) return null;
  // `[[[x` is not a link opener: the first of three brackets is literal text and the second pair would still be wrong to claim.
  if (textBefore[open - 1] === '[') return null;
  return { offset: open, query };
}

export type PickerEntry =
  | { readonly kind: 'item'; readonly id: string; readonly title: string }
  | { readonly kind: 'create'; readonly title: string };

export type PickerStatus = 'loading' | 'ready' | 'error';

export interface PickerView {
  readonly query: string;
  readonly status: PickerStatus;
  readonly entries: readonly PickerEntry[];
  /** Index of the highlighted entry, or -1 when there are none. */
  readonly selected: number;
  /** A fixed sentence for the last create failure, or null. */
  readonly message: string | null;
}

const sameTitle = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The listed entries: the items found (at most `PICKER_RESULT_MAX`) and, for a non-empty query that no result matches exactly, "Create <text>". */
export function buildEntries(query: string, items: readonly PickerItem[]): readonly PickerEntry[] {
  const entries: PickerEntry[] = items.slice(0, PICKER_RESULT_MAX).map((item) => ({ kind: 'item', id: item.id, title: item.title }));
  const title = query.trim();
  if (title !== '' && !items.some((item) => sameTitle(item.title, title))) entries.push({ kind: 'create', title });
  return entries;
}

/** The keys the picker owns while it is open; everything else reaches the editor. */
export type PickerKeyAction = 'down' | 'up' | 'choose' | 'dismiss';

export function pickerKeyAction(key: string): PickerKeyAction | null {
  switch (key) {
    case 'ArrowDown':
      return 'down';
    case 'ArrowUp':
      return 'up';
    case 'Enter':
    case 'Tab':
      return 'choose';
    case 'Escape':
      return 'dismiss';
    default:
      return null;
  }
}

export const wrapIndex = (index: number, delta: number, count: number): number => (count === 0 ? -1 : (((index + delta) % count) + count) % count);

export interface PickerChoice {
  readonly entry: PickerEntry;
  /** The item the wikilink points at: the one chosen, or the note just created. */
  readonly targetItemId: string;
  readonly title: string;
}

export interface PickerControllerOptions {
  /** The host's title typeahead. An empty query should answer the most recent items. Rejecting is an `error` state, not an exception. */
  readonly searchItems: (query: string) => Promise<readonly PickerItem[]>;
  /** Creates a note titled `title` and returns it, or null when it could not be created. */
  readonly createNote: (title: string) => Promise<PickerItem | null>;
  /** Called with a chosen entry once its target is known (an existing item, or the created note). */
  readonly onChoose: (choice: PickerChoice) => void;
  /** Escape was pressed: the host should remember the dismissed trigger and feed `update(null)`. */
  readonly onDismiss?: () => void;
  /** Called whenever the visible view changes; null when the picker closes. */
  readonly onView: (view: PickerView | null) => void;
  readonly debounceMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export const PICKER_CREATE_FAILED = 'The note could not be created. Nothing was inserted.';

export interface PickerController {
  /** Feed the current trigger (or null when the caret is not in one). The same query again changes nothing. */
  update(trigger: PickerTrigger | null): void;
  /** Handles a key; true when the picker took it. */
  handleKey(key: string): boolean;
  /** Choose by index (a click). */
  choose(index: number): void;
  hover(index: number): void;
  readonly isOpen: boolean;
  destroy(): void;
}

/** The controller: one open picker at a time, one search in flight that matters (a later query supersedes an earlier answer). */
export function createPickerController(options: PickerControllerOptions): PickerController {
  const debounceMs = options.debounceMs ?? 150;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let open = false;
  let query = '';
  let items: readonly PickerItem[] = [];
  let status: PickerStatus = 'loading';
  let selected = -1;
  let message: string | null = null;
  let timer: unknown;
  let request = 0;
  let creating = false;

  const entries = (): readonly PickerEntry[] => buildEntries(query, status === 'error' ? [] : items);
  const publish = (): void => {
    if (!open) return options.onView(null);
    const list = entries();
    if (selected >= list.length) selected = list.length - 1;
    if (selected < 0 && list.length > 0) selected = 0;
    options.onView({ query, status, entries: list, selected: list.length === 0 ? -1 : selected, message });
  };

  const search = (text: string): void => {
    const mine = ++request;
    status = 'loading';
    options.searchItems(text).then(
      (found) => {
        if (mine !== request || !open) return;
        items = found;
        status = 'ready';
        selected = 0;
        publish();
      },
      () => {
        if (mine !== request || !open) return;
        items = [];
        status = 'error';
        publish();
      },
    );
  };

  const close = (): void => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    request++;
    const wasOpen = open;
    open = false;
    query = '';
    items = [];
    selected = -1;
    message = null;
    if (wasOpen) options.onView(null);
  };

  const choose = (index: number): void => {
    const entry = entries()[index];
    if (!open || entry === undefined || creating) return;
    if (entry.kind === 'item') {
      options.onChoose({ entry, targetItemId: entry.id, title: entry.title });
      return;
    }
    creating = true;
    message = null;
    options.createNote(entry.title).then(
      (created) => {
        creating = false;
        if (!open) return;
        if (created === null) {
          message = PICKER_CREATE_FAILED;
          publish();
          return;
        }
        options.onChoose({ entry, targetItemId: created.id, title: created.title });
      },
      () => {
        creating = false;
        if (!open) return;
        message = PICKER_CREATE_FAILED;
        publish();
      },
    );
  };

  return {
    update(trigger) {
      if (trigger === null) return close();
      if (open && trigger.query === query) return;
      const first = !open;
      open = true;
      query = trigger.query;
      message = null;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      status = 'loading';
      if (first) {
        selected = -1;
        items = [];
        search(query);
      } else {
        // Keep the previous answer on screen while the next one is on its way, so the list does not flash empty on every keystroke.
        request++;
        const text = query;
        timer = setTimer(() => {
          timer = undefined;
          search(text);
        }, debounceMs);
      }
      publish();
    },
    handleKey(key) {
      if (!open) return false;
      const action = pickerKeyAction(key);
      if (action === null) return false;
      const count = entries().length;
      switch (action) {
        case 'down':
        case 'up':
          if (count === 0) return false;
          selected = wrapIndex(selected, action === 'down' ? 1 : -1, count);
          publish();
          return true;
        case 'choose':
          if (count === 0 || selected < 0) return false;
          choose(selected);
          return true;
        case 'dismiss':
          options.onDismiss?.();
          return true;
      }
    },
    choose,
    hover(index) {
      if (!open || index === selected || index < 0 || index >= entries().length) return;
      selected = index;
      publish();
    },
    get isOpen() {
      return open;
    },
    destroy: close,
  };
}
