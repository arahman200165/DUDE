// IME proof page: two Tiptap editors (replica A and replica B), each on its own Y.Doc, bound to one text element's Y.XmlFragment,
// with a manual update relay so a "remote" edit can land while a composition is open on A.
import * as Y from 'yjs';
import { mountTiptap } from '../src/text-edit.ts';
import { fillFragment } from '../src/doc.ts';

declare global { interface Window { __ime: any } }
const docA = new Y.Doc();
const docB = new Y.Doc();
const fa = docA.getXmlFragment('t');
const fb = docB.getXmlFragment('t');
fillFragment(fa, 'hello world');
Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
let relay = true;
let deferMode = false;
let queue: { to: 'A' | 'B'; u: Uint8Array }[] = [];
docA.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== 'relay') { if (relay) Y.applyUpdate(docB, u, 'relay'); else queue.push({ to: 'B', u }); } });
docB.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== 'relay') { if (relay) Y.applyUpdate(docA, u, 'relay'); else queue.push({ to: 'A', u }); } });
const hostA = document.getElementById('a')!;
const hostB = document.getElementById('b')!;
const edA = mountTiptap(hostA, fa);
const edB = mountTiptap(hostB, fb);
const events: string[] = [];
(edA.view.dom as HTMLElement).addEventListener('compositionstart', () => events.push('start'));
(edA.view.dom as HTMLElement).addEventListener('compositionupdate', (e) => events.push('update:' + (e as CompositionEvent).data));
(edA.view.dom as HTMLElement).addEventListener('compositionend', (e) => { events.push('end:' + (e as CompositionEvent).data); if (deferMode) setTimeout(() => window.__ime.flush(), 120); });
const text = (d: Y.XmlFragment) => { const out: string[] = []; d.forEach((n) => out.push((n as Y.XmlElement).toString().replace(/<[^>]+>/g, ''))); return out.join('|'); };
window.__ime = {
  edA, edB, events,
  textA: () => edA.getText(), textB: () => edB.getText(), fragA: () => text(fa), fragB: () => text(fb),
  domA: () => hostA.innerText, domB: () => hostB.innerText,
  holdRelay(on: boolean) { relay = !on; if (relay && !(deferMode && edA.view.composing)) { const q = queue; queue = []; for (const m of q) Y.applyUpdate(m.to === 'A' ? docA : docB, m.u, 'relay'); } },
  /** deliver queued remote updates now (this is the "remote update arrives mid-composition" moment) */
  /** mitigation: remote updates for the editing replica wait until its composition has ended */
  setDefer(on: boolean) { deferMode = on; },
  flush() { if (deferMode && edA.view.composing) return 0; const q = queue; queue = []; for (const m of q) Y.applyUpdate(m.to === 'A' ? docA : docB, m.u, 'relay'); return q.length; },
  isComposing: () => edA.view.composing,
  selectionA: () => edA.state.selection.from,
  remoteInsertB(pos: number, s: string) { edB.chain().insertContentAt(pos, s).run(); },
  docsEqual: () => Y.encodeStateAsUpdate(docA).length > 0 && text(fa) === text(fb),
};
