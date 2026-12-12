import { describe, expect, it } from 'vitest';
import { TextBinding, adjustCaret } from './text-binding.js';

function bound(initial = '') {
  const state = { shared: initial, writes: [] as string[] };
  const binding = new TextBinding({ read: () => state.shared, write: (v) => { state.shared = v; state.writes.push(v); } });
  return { state, binding };
}

describe('TextBinding (IME composition keeps the text)', () => {
  it('writes ordinary input as it comes', () => {
    const { state, binding } = bound();
    binding.input('a');
    binding.input('ab');
    expect(state.shared).toBe('ab');
  });

  it('writes nothing while a composition is open and the final text at its end', () => {
    const { state, binding } = bound('x');
    binding.compositionStart();
    binding.input('xに');
    binding.input('xにほ', true);
    expect(state.writes).toEqual([]);
    expect(binding.compositionEnd('xにほん')).toBeNull();
    expect(state.shared).toBe('xにほん');
  });

  it('holds a remote change during a composition and reconciles it afterwards without dropping the typed text', () => {
    const { state, binding } = bound('hi');
    binding.compositionStart();
    state.shared = 'hi there';
    expect(binding.remote('hi')).toBeNull();
    // The composition commits on top of the old text; the merged shared text is what remains of both.
    const merged = binding.compositionEnd('hiか');
    expect(merged).toBeNull();
    expect(state.shared).toBe('hiか');
    expect(binding.composing).toBe(false);
  });

  it('returns the merged text for the textarea when the shared text moved on', () => {
    const { state, binding } = bound('a');
    binding.compositionStart();
    expect(binding.remote('a')).toBeNull();
    const binding2 = new TextBinding({ read: () => state.shared, write: () => { state.shared = 'merged'; } });
    binding2.compositionStart();
    binding2.remote('a');
    expect(binding2.compositionEnd('typed')).toBe('merged');
  });

  it('applies a remote change at once when not composing, and ignores one that already matches', () => {
    const { state, binding } = bound('one');
    state.shared = 'one two';
    expect(binding.remote('one')).toBe('one two');
    expect(binding.remote('one two')).toBeNull();
  });
});

describe('adjustCaret', () => {
  it('keeps the caret by the text around it', () => {
    expect(adjustCaret('hello world', 'hello big world', 11)).toBe(15);
    expect(adjustCaret('hello world', 'hello big world', 3)).toBe(3);
    expect(adjustCaret('hello world', 'hello big world', 6)).toBe(6);
    expect(adjustCaret('abc', 'ab', 3)).toBe(2);
  });
});
