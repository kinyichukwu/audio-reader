/**
 * src/__tests__/summarize.test.ts
 *
 * Test suite for src/summarize.ts.
 *
 * Covered:
 *  - extractiveSummarize: empty input, fewer/equal/more sentences than maxOut,
 *    stop-word-only sentences, TF-IDF ranking, original reading order
 *  - pickTopN: boundary values for each bucket
 */

import { describe, it, expect } from 'vitest';
import { extractiveSummarize, pickTopN } from '../summarize';

/* ------------------------------------------------------------------ */
/* extractiveSummarize                                                   */
/* ------------------------------------------------------------------ */

describe('extractiveSummarize', () => {
  /* 1. Empty input */
  it('returns zero-count result for empty input', () => {
    const result = extractiveSummarize([]);
    expect(result).toEqual({ selected: [], totalSentences: 0, totalWords: 0 });
  });

  /* 2. Fewer sentences than maxOut — returns all unchanged */
  it('returns all sentences when fewer than maxOut', () => {
    const sentences = [
      'Photosynthesis converts sunlight into chemical energy.',
      'Mitochondria produce adenosine triphosphate for cellular work.',
      'Ribosomes translate messenger RNA into functional proteins.',
    ];
    const result = extractiveSummarize(sentences, 10);
    expect(result.selected).toEqual(sentences);
    expect(result.totalSentences).toBe(3);
    expect(result.totalWords).toBe(sentences.reduce((n, s) => n + s.split(/\s+/).length, 0));
  });

  /* 3. Exactly maxOut sentences — returns all */
  it('returns all sentences when count equals maxOut', () => {
    const sentences = Array.from({ length: 5 }, (_, i) =>
      `Sentence number ${i + 1} contains unique informative words about topic ${i + 1}.`,
    );
    const result = extractiveSummarize(sentences, 5);
    expect(result.selected).toHaveLength(5);
    expect(result.selected).toEqual(sentences);
  });

  /* 4. More sentences than maxOut — returns exactly maxOut */
  it('returns exactly maxOut sentences when input exceeds maxOut', () => {
    const sentences = Array.from({ length: 20 }, (_, i) =>
      `The researcher discovered unique phenomena regarding experiment number ${i + 1} during laboratory analysis.`,
    );
    const result = extractiveSummarize(sentences, 5);
    expect(result.selected).toHaveLength(5);
    expect(result.totalSentences).toBe(20);
  });

  /* 5. Returned sentences are in original reading order (indices non-decreasing) */
  it('returns selected sentences in original reading order', () => {
    // Build sentences with unique vocabulary so scoring is meaningful
    const sentences = [
      'Quantum entanglement demonstrates nonlocal correlations between particles.',
      'Classical mechanics describes trajectories using differential equations.',
      'Thermodynamics governs entropy production in irreversible processes.',
      'Electromagnetism unifies electric forces and magnetic fields elegantly.',
      'General relativity models gravitational curvature of spacetime geometry.',
      'Statistical mechanics connects microscopic states to macroscopic observables.',
      'Nuclear physics investigates proton neutron interactions inside atomic nuclei.',
      'Optics examines refraction diffraction and interference of light waves.',
    ];
    const result = extractiveSummarize(sentences, 4);
    expect(result.selected).toHaveLength(4);

    // Verify each selected sentence appears in the original array
    for (const s of result.selected) {
      expect(sentences).toContain(s);
    }

    // Verify non-decreasing original indices (reading order preserved)
    const indices = result.selected.map(s => sentences.indexOf(s));
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1]);
    }
  });

  /* 6. Stop-word-only sentences score 0 and are not selected when better exist */
  it('does not select stop-word-only sentences when better sentences exist', () => {
    const stopWordOnly = 'the a and or but in on at to for of with by';
    const informative = [
      'Blockchain technology enables decentralized cryptographic transactions securely.',
      'Machine learning algorithms optimize neural network weights iteratively.',
      'Distributed databases replicate data across geographic regions reliably.',
      'Containerization isolates application dependencies using operating-system virtualization.',
      'Microservices architecture decomposes monolithic applications into deployable services.',
    ];
    // Place the stop-word sentence among informative ones; maxOut=5 selects all informative ones
    const sentences = [stopWordOnly, ...informative];
    const result = extractiveSummarize(sentences, 5);

    expect(result.selected).toHaveLength(5);
    expect(result.selected).not.toContain(stopWordOnly);
    // All returned sentences should be from the informative list
    for (const s of result.selected) {
      expect(informative).toContain(s);
    }
  });

  /* 7. TF-IDF ranking — the more informative sentence wins */
  it('selects the sentence with more unique informative words over a trivial one', () => {
    // Sentence A: many unique content words (high TF-IDF score expected)
    const sentenceA =
      'Photosynthesis captures solar radiation converting carbon dioxide into glucose oxygen.';
    // Sentence B: only generic repeated words (lower score)
    const sentenceB = 'Things happen sometimes somewhere somehow something does occur regularly.';

    // Pad with enough additional unique sentences so the corpus is > maxOut
    // and TF-IDF scoring is actually triggered.
    const padding = Array.from({ length: 15 }, (_, i) =>
      `Generic filler statement number ${i + 1} padding corpus size adequately beyond limit.`,
    );
    const sentences = [sentenceA, sentenceB, ...padding];

    // maxOut=1: only one sentence chosen — should be sentenceA
    const result = extractiveSummarize(sentences, 1);
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]).toBe(sentenceA);
  });

  /* 8. totalWords counts all whitespace-separated words across all sentences */
  it('totalWords equals the sum of whitespace-split word counts across all sentences', () => {
    const sentences = ['Hello world foo.', 'Bar baz qux quux.', 'One two three four five.'];
    const expected = sentences.reduce((n, s) => n + s.split(/\s+/).length, 0);
    const result = extractiveSummarize(sentences, 10);
    expect(result.totalWords).toBe(expected);
  });
});

/* ------------------------------------------------------------------ */
/* pickTopN                                                               */
/* ------------------------------------------------------------------ */

describe('pickTopN', () => {
  /* 9. ≤15 sentences → returns full count */
  it('returns the exact count for documents with 15 or fewer sentences', () => {
    expect(pickTopN(0)).toBe(0);
    expect(pickTopN(1)).toBe(1);
    expect(pickTopN(8)).toBe(8);
    expect(pickTopN(15)).toBe(15);
  });

  /* 10. 16–50 → returns 8 */
  it('returns 8 for documents with 16 to 50 sentences', () => {
    expect(pickTopN(16)).toBe(8);
    expect(pickTopN(33)).toBe(8);
    expect(pickTopN(50)).toBe(8);
  });

  /* 11. 51–150 → returns 12 */
  it('returns 12 for documents with 51 to 150 sentences', () => {
    expect(pickTopN(51)).toBe(12);
    expect(pickTopN(100)).toBe(12);
    expect(pickTopN(150)).toBe(12);
  });

  /* 12. 151+ → returns 16 */
  it('returns 16 for documents with more than 150 sentences', () => {
    expect(pickTopN(151)).toBe(16);
    expect(pickTopN(500)).toBe(16);
    expect(pickTopN(10000)).toBe(16);
  });
});
