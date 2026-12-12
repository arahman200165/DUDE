/**
 * Spec kit (never imported by production code): a hand-built minimal PDF for the viewer specs (32-SS4, Milestone 977). One Helvetica content stream per page, an optional `/Rotate`, `/MediaBox` size
 * and an outline tree whose entries point at pages with `/XYZ` destinations. ASCII only, so a string length is a byte length and the xref offsets are exact.
 */
export interface MiniPdfPage {
  /** One string per line, drawn with Helvetica 12 at x = 72 from y = 700 down in steps of 14. */
  text?: string[];
  rotate?: number;
  width?: number;
  height?: number;
}

export interface MiniOutline {
  title: string;
  /** 0-based page. */
  page: number;
  children?: MiniOutline[];
}

export interface MiniPdfOptions {
  pages: MiniPdfPage[];
  outline?: MiniOutline[];
}

const esc = (text: string): string => text.replace(/[\\()]/g, (ch) => `\\${ch}`);

export function buildMiniPdf(options: MiniPdfOptions): Uint8Array {
  const n = options.pages.length;
  const objects = new Map<number, string>();
  const pageId = (i: number): number => 5 + 2 * i;
  const contentId = (i: number): number => 4 + 2 * i;
  objects.set(2, `<< /Type /Pages /Kids [${options.pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${n} >>`);
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  options.pages.forEach((page, i) => {
    const lines = (page.text ?? []).map((line, k) => `BT /F1 12 Tf 72 ${700 - 14 * k} Td (${esc(line)}) Tj ET`).join('\n');
    objects.set(contentId(i), `<< /Length ${lines.length} >>\nstream\n${lines}\nendstream`);
    const rotate = page.rotate !== undefined ? ` /Rotate ${page.rotate}` : '';
    objects.set(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width ?? 612} ${page.height ?? 792}]${rotate} /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId(i)} 0 R >>`);
  });
  let next = 4 + 2 * n;
  let catalogExtra = '';
  if (options.outline !== undefined && options.outline.length > 0) {
    const rootId = next++;
    const build = (items: MiniOutline[], parent: number): { first: number; last: number; count: number } => {
      const ids = items.map(() => next++);
      let count = items.length;
      items.forEach((item, k) => {
        const parts = [`/Title (${esc(item.title)})`, `/Parent ${parent} 0 R`, `/Dest [${pageId(item.page)} 0 R /XYZ 72 700 0]`];
        if (k > 0) parts.push(`/Prev ${ids[k - 1]} 0 R`);
        if (k < items.length - 1) parts.push(`/Next ${ids[k + 1]} 0 R`);
        if (item.children !== undefined && item.children.length > 0) {
          const sub = build(item.children, ids[k]);
          parts.push(`/First ${sub.first} 0 R /Last ${sub.last} 0 R /Count ${sub.count}`);
          count += sub.count;
        }
        objects.set(ids[k], `<< ${parts.join(' ')} >>`);
      });
      return { first: ids[0], last: ids[ids.length - 1], count };
    };
    const tree = build(options.outline, rootId);
    objects.set(rootId, `<< /Type /Outlines /First ${tree.first} 0 R /Last ${tree.last} 0 R /Count ${tree.count} >>`);
    catalogExtra = ` /Outlines ${rootId} 0 R`;
  }
  objects.set(1, `<< /Type /Catalog /Pages 2 0 R${catalogExtra} >>`);
  const size = Math.max(...objects.keys()) + 1;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < size; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects.get(id) ?? 'null'}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let id = 1; id < size; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
