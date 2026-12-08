import { isValidAccelerator, parseAttachPaths, parseGrantId, parseHotkeyArgs, parseQuickSubmit } from './quick-capture-contract';

const id = 'A'.repeat(32);
const polluted = JSON.parse('{"draft":{},"__proto__":{"grants":["x"]}}') as unknown;

describe('quick-capture contract parsers (hostile renderer payloads)', () => {
  it('parseQuickSubmit accepts a draft with text, a link or a remark and opaque grant ids', () => {
    expect(parseQuickSubmit([{ draft: { text: 'hi' }, grants: [id] }])).toEqual({ ok: true, value: { draft: { text: 'hi' }, grants: [id] } });
    expect(parseQuickSubmit([{ draft: { url: 'https://example.com/a', remark: 'r' } }])).toMatchObject({ ok: true });
  });

  it.each([
    [[]], [[{}, {}]], [[null]], [['x']], [[[]]], [[{ draft: 'x' }]], [[{ draft: {}, extra: 1 }]], [[{ draft: { paths: ['C:\\Windows\\win.ini'] } }]],
    [[{ draft: { path: 'C:\\x' } }]], [[{ draft: { text: 5 } }]], [[{ draft: { text: 'x'.repeat(256 * 1024 + 1) } }]], [[{ draft: { url: 'file:///C:/x' } }]], [[{ draft: { url: 'javascript:alert(1)' } }]],
    [[{ draft: { url: 'https://u:p@example.com/' } }]], [[{ draft: { remark: 'x'.repeat(4001) } }]], [[{ draft: {}, grants: 'abc' }]], [[{ draft: {}, grants: ['C:\\Windows\\win.ini'] }]],
    [[{ draft: {}, grants: ['../../etc/passwd-aaaaaaaa'] }]], [[{ draft: {}, grants: [id, id] }]], [[{ draft: {}, grants: Array.from({ length: 51 }, (_, i) => `${i}`.padStart(20, 'a')) }]], [[polluted]],
    [[Object.create({ draft: {} })]],
  ])('parseQuickSubmit refuses %j', (args) => {
    expect(parseQuickSubmit(args as unknown[]).ok).toBe(false);
  });

  it('parseAttachPaths takes only absolute local paths and a bounded list', () => {
    expect(parseAttachPaths([['C:\\Users\\a\\x.txt', '/home/a/y']]).ok).toBe(true);
    for (const args of [[], [[]], [['relative.txt']], [['C:\\a\\..\\b']], [['\\\\?\\C:\\x']], [['C:\\a\u0000b']], [[5]], ['C:\\x'], [['C:\\x'], 1], [Array.from({ length: 51 }, () => 'C:\\x')]]) {
      expect(parseAttachPaths(args as unknown[]).ok, JSON.stringify(args)).toBe(false);
    }
  });

  it('parseGrantId and parseHotkeyArgs are exact', () => {
    expect(parseGrantId([id]).ok).toBe(true);
    for (const args of [[], [5], ['short'], ['x'.repeat(65)], [id, id], ['a b'.padEnd(20, 'c')]]) expect(parseGrantId(args as unknown[]).ok).toBe(false);
    expect(parseHotkeyArgs(['Control+Alt+N'])).toEqual({ ok: true, value: 'Control+Alt+N' });
    expect(parseHotkeyArgs([null])).toEqual({ ok: true, value: null });
    for (const args of [[], ['N'], ['Control+'], [5], ['Control+Alt+N', 1], ['Control+Banana+N'], ['x'.repeat(101)], [{}]]) expect(parseHotkeyArgs(args as unknown[]).ok, JSON.stringify(args)).toBe(false);
  });

  it('isValidAccelerator needs a modifier and a real key', () => {
    expect(isValidAccelerator('CommandOrControl+Shift+F12')).toBe(true);
    expect(isValidAccelerator('F12')).toBe(false);
    expect(isValidAccelerator('Control+Alt')).toBe(false);
  });
});
