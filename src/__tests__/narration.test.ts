import { describe, expect, it } from 'vitest';
import { buildPronouncer, normalizeRules, prepareNarration, splitLongPassage } from '../narration';

describe('pronunciation dictionary', () => {
  it('matches literal, whole, Unicode terms with the longest match first', () => {
    const speak = buildPronouncer(normalizeRules([
      { term: 'C++', spoken: 'C plus plus' },
      { term: 'São', spoken: 'one' },
      { term: 'São Paulo', spoken: 'two' },
      { term: 'SQL', spoken: 'sequel', matchCase: true },
      { term: 'sequel', spoken: 'follow up' },
      { term: '[*]', spoken: '$&' },
    ]));
    expect(speak('C++ in São Paulo. São, são, maçãsão!')).toBe('C plus plus in two. one, one, maçãsão!');
    expect(speak('SQL or sql? MySQL, SQL2 and sequel. [*]')).toBe('sequel or sql? MySQL, SQL2 and follow up. $&');
  });

  it('validates saved values and removes empty or duplicate entries', () => {
    expect(normalizeRules({})).toEqual([]);
    expect(normalizeRules([null, { term: 'bad' }, { term: ' ', spoken: 'a' },
      { term: ' test ', spoken: ' spoken ' }, { term: 'TEST', spoken: 'duplicate' },
    ])).toEqual([{ term: 'test', spoken: 'spoken', matchCase: false }]);
  });

  it('maps original chapters into normalized spoken text without changing the document', () => {
    const original = ['  One   SQL  query. ', '🌎', ' A   second chapter.'];
    const result = prepareNarration(original, [{ term: 'SQL', spoken: 'sequel', matchCase: true }], [
      { id: '2', title: 'Part two', startIndex: 2, endIndex: 3, level: 0 },
    ]);
    expect(result.text).toBe('One sequel query. 🌎 A second chapter.');
    expect(result.text.slice(result.chapters[0].startOffset)).toBe('A second chapter.');
    expect(original[0]).toBe('  One   SQL  query. ');
  });

  it('bounds model inputs without dropping long words or splitting an emoji', () => {
    const long = 'a'.repeat(359) + '🌎' + 'b'.repeat(483);
    const parts = splitLongPassage(long);
    expect(parts.join('')).toBe(long);
    expect(parts[0]).toHaveLength(359);
    expect(parts.every(p => p.length <= 360)).toBe(true);
  });
});
