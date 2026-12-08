import { describe, expect, it } from 'vitest';
import { CAPTURE_FAILURE_MESSAGES, describeCaptureKind, describeCaptureLabel, describeQueue, queueStateLabel } from './savesphere-capture-queue';

describe('the waiting-to-upload words', () => {
  it('labels a capture by its title, else the first line of its text, else its link host, else its first file', () => {
    expect(describeCaptureLabel({ title: '  A title ', text: 'body' }, ['f.txt'])).toBe('A title');
    expect(describeCaptureLabel({ text: '\n\n  first line  \nsecond' }, [])).toBe('first line');
    expect(describeCaptureLabel({ url: 'https://www.example.com/a/b?c=d' }, ['f.txt'])).toBe('example.com');
    expect(describeCaptureLabel({ url: 'not a url' }, [])).toBe('Link');
    expect(describeCaptureLabel({}, ['', 'photo.png'])).toBe('photo.png');
    expect(describeCaptureLabel({}, [])).toBe('Capture');
    expect(describeCaptureLabel({ title: 'x'.repeat(200) }, [])).toHaveLength(80);
  });

  it('names the kind', () => {
    expect(describeCaptureKind({}, 0)).toBe('Text');
    expect(describeCaptureKind({ url: 'https://a.test' }, 0)).toBe('Link');
    expect(describeCaptureKind({}, 1)).toBe('File');
    expect(describeCaptureKind({ url: 'https://a.test' }, 3)).toBe('3 files');
  });

  it('has a fixed sentence per failure and the PD-164 words', () => {
    expect(Object.keys(CAPTURE_FAILURE_MESSAGES).sort()).toEqual(['gave-up', 'refused', 'too-large']);
    expect(queueStateLabel('locally-saved')).toBe('locally saved');
    expect(describeQueue([])).toBe('');
  });
});
