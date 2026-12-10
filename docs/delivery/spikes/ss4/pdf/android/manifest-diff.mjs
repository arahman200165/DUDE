// Lists permissions and components (name, exported) of two merged manifests and prints the difference.
import { readFileSync } from 'node:fs';
const parse = (f) => { const x = readFileSync(f, 'utf8'); const perms = [...x.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]).sort();
  const comps = [...x.matchAll(/<(activity|activity-alias|service|receiver|provider)\b([^>]*)>/g)].map((m) => { const n = /android:name="([^"]+)"/.exec(m[2])?.[1]; const e = /android:exported="([^"]+)"/.exec(m[2])?.[1] ?? '-'; return `${m[1]} ${n} exported=${e}`; }).sort();
  return { perms, comps }; };
const [a, b] = [parse(process.argv[2]), parse(process.argv[3])];
const diff = (x, y) => x.filter((v) => !y.includes(v));
console.log('permissions only in new:', diff(b.perms, a.perms), '\npermissions only in SS3:', diff(a.perms, b.perms));
console.log('components only in new:\n  ' + diff(b.comps, a.comps).join('\n  ') + '\ncomponents only in SS3:\n  ' + diff(a.comps, b.comps).join('\n  '));
console.log('permission set (new):', b.perms.join(', '));
console.log('exported (new):', b.comps.filter((c) => c.endsWith('exported=true')).join(' | '));
