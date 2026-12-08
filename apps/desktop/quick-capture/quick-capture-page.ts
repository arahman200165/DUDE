import type { QuickCaptureApi, QuickCaptureAttachment, QuickCaptureShown } from './quick-capture-contract';

/**
 * PLACEHOLDER page script for the quick-capture window (32-SS3, Milestone 901). It exercises the whole `window.quickCapture` contract (offer the clipboard, attach by drop or dialog, save,
 * close) so the main-process half can be driven end to end; the renderer UI task replaces it. It runs in the sandboxed page with no Node and no `ipcRenderer`, builds DOM with
 * `textContent` only (never HTML) and keeps no paths: attachments are opaque grant ids.
 */
declare global { interface Window { quickCapture: QuickCaptureApi } }

const bridge = window.quickCapture;
const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const text = el<HTMLTextAreaElement>('text');
const offer = el<HTMLDivElement>('offer');
const list = el<HTMLUListElement>('files');
const message = el<HTMLParagraphElement>('message');
let attachments: QuickCaptureAttachment[] = [];
let clipboardOffer: string | null = null;
let saving = false;

function renderFiles(): void {
  list.replaceChildren(...attachments.map((a) => {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `${a.name} (${a.size} bytes)`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => { attachments = attachments.filter((x) => x.grantId !== a.grantId); void bridge.release(a.grantId); renderFiles(); });
    item.append(name, remove);
    return item;
  }));
}

function reset(shown: QuickCaptureShown): void {
  text.value = '';
  attachments = [];
  renderFiles();
  clipboardOffer = shown.clipboardText;
  offer.hidden = clipboardOffer === null;
  message.textContent = shown.status?.message ?? (shown.hotkeyProblem ? 'The global shortcut could not be registered; another app may be using it.' : '');
  text.focus();
}

async function addFiles(promise: ReturnType<QuickCaptureApi['pickFiles']>): Promise<void> {
  const result = await promise;
  if (!result.ok) { message.textContent = result.error.message; return; }
  attachments = [...attachments, ...result.result.attachments];
  renderFiles();
  if (result.result.skipped > 0) message.textContent = `${result.result.skipped} item(s) were not files and were skipped.`;
}

const URL_ONLY = /^https?:\/\/\S+$/i;

async function save(): Promise<void> {
  if (saving) return;
  const value = text.value.trim();
  if (value === '' && attachments.length === 0) { message.textContent = 'Nothing to save yet.'; return; }
  saving = true;
  try {
    // A pasted link becomes a bookmark; anything else is the note's text.
    const draft = URL_ONLY.test(value) ? { url: value } : value === '' ? {} : { text: text.value };
    const result = await bridge.submit({ draft, grants: attachments.map((a) => a.grantId) });
    if (!result.ok) { message.textContent = result.error.message; return; }
    message.textContent = result.result.message ?? 'Saved.';
    await bridge.hide();
  } finally { saving = false; }
}

text.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) { event.preventDefault(); void save(); }
});
el('save').addEventListener('click', () => { void save(); });
el('pick').addEventListener('click', () => { void addFiles(bridge.pickFiles()); });
el('use-clipboard').addEventListener('click', () => { if (clipboardOffer !== null) { text.value = clipboardOffer; offer.hidden = true; text.focus(); } });
document.addEventListener('dragover', (event) => { event.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragleave', (event) => { if (event.relatedTarget === null) document.body.classList.remove('dragging'); });
document.addEventListener('drop', (event) => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length > 0) { void addFiles(bridge.attachDropped(files)); return; }
  const dropped = event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain') || '';
  if (dropped !== '') text.value = text.value === '' ? dropped.trim() : `${text.value}\n${dropped.trim()}`;
});
bridge.onShown(reset);
bridge.onStatusChanged((status) => { if (status.message !== null) message.textContent = status.message; });
bridge.ready();
