// Image-bomb fixtures for the PD-236 header/dimension guard prototype. Written to corpus/bomb/ (git-ignored).
//   40000x40000 1-bit PNG (200 MB of pixels, ~0.2 MB on disk), 9000x9000 PNG (81 MP, 1-bit), a JPEG whose SOF claims
//   65000x65000 (header only, undecodable), and a legitimate 12000x3000 PNG that exceeds OcrEngine.MaxImageDimension.
import { createDeflate } from 'node:zlib';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
const dir = join(dirname(fileURLToPath(import.meta.url)), 'bomb'); mkdirSync(dir, { recursive: true });
const crcT = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
async function png(name, w, h) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1; ihdr[9] = 0; // 1-bit grayscale
  const rowBytes = 1 + Math.ceil(w / 8), row = Buffer.alloc(rowBytes);
  const z = createDeflate({ level: 9 }); const parts = []; z.on('data', d => parts.push(d));
  for (let y = 0; y < h; y++) { if (!z.write(row)) await once(z, 'drain'); }
  z.end(); await once(z, 'end');
  const out = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.concat(parts)), chunk('IEND', Buffer.alloc(0))]);
  writeFileSync(join(dir, name), out); console.log(name, out.length, 'bytes');
}
await png('bomb-png-40000x40000.png', 40000, 40000);
await png('bomb-png-9000x9000.png', 9000, 9000);
await png('wide-png-12000x3000.png', 12000, 3000);
const sof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0xfd, 0xe8, 0xfd, 0xe8, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]); // 0xFDE8 = 65000
writeFileSync(join(dir, 'bomb-jpeg-65000x65000.jpg'), sof);
