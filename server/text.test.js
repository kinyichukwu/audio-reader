// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { packJobChunks, sanitizeDownloadStem, splitSentences } from './text.js';

describe('server/text.js', () => {
  it('splits sentences while preserving terminal punctuation and collapsing whitespace', () => {
    expect(splitSentences('  Hello   world!  How are you?  Fine. ')).toEqual([
      'Hello world!',
      'How are you?',
      'Fine.',
    ]);
    expect(splitSentences('')).toEqual([]);
  });

  it('packs subsequent sentences up to maxChars while keeping chunk 0 solo', () => {
    const sentences = ['First.', 'Second sentence.', 'Third sentence.', 'Fourth sentence is longer.'];
    const packed = packJobChunks(sentences, 35);
    expect(packed[0]).toBe('First.');
    expect(packed[1]).toBe('Second sentence. Third sentence.');
    expect(packed[2]).toBe('Fourth sentence is longer.');
  });

  it('sanitizes filenames for Content-Disposition headers', () => {
    expect(sanitizeDownloadStem('My: Great / Book?.pdf')).toBe('My_ Great _ Book_');
    expect(sanitizeDownloadStem('   ')).toBe('audio');
  });
});
