import { describe, it, expect } from 'vitest';
import { splitDocumentText } from '../pdf';

describe('src/pdf.ts', () => {
  it('splits document text into trimmed non-empty sentences', () => {
    expect(splitDocumentText('Hello world. Second sentence!  Trailing fragment')).toEqual([
      'Hello world.',
      'Second sentence!',
      'Trailing fragment',
    ]);
  });

  it('returns empty array for blank text', () => {
    expect(splitDocumentText('   \n\t  ')).toEqual([]);
  });
});
