/**
 * src/summarize.ts — Offline extractive document summarization.
 *
 * Ranks sentences by TF-IDF importance and returns the top N in their
 * original reading order. Zero network requests, zero model downloads.
 */

const STOP_WORDS = new Set([
  'a','an','the','and','or','but','in','on','at','to','for','of','with',
  'by','from','is','was','are','were','be','been','being','have','has',
  'had','do','does','did','will','would','could','should','may','might',
  'shall','can','not','no','nor','so','yet','it','its','this','that',
  'these','those','i','me','my','we','our','you','your','he','she','they',
  'them','his','her','their','what','which','who','when','where','why',
  'how','all','each','every','few','more','most','other','some','such',
  'than','then','just','as','if','about','after','before','between','into',
  'through','during','while','although','though','because','since','until',
  'very','also','only','even','still','any','many','much','same','own',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Extract the most representative sentences from a list using TF-IDF
 * scoring, returning them in their original order.
 *
 * @param sentences  The pre-split sentence array (e.g. doc.textChunks)
 * @param maxOut     Maximum sentences to include in the output (default 10)
 */
export function extractiveSummarize(sentences: string[], maxOut = 10): {
  selected: string[];
  totalSentences: number;
  totalWords: number;
} {
  const totalSentences = sentences.length;
  const totalWords = sentences.reduce((n, s) => n + s.split(/\s+/).length, 0);

  if (totalSentences === 0) return { selected: [], totalSentences: 0, totalWords: 0 };
  if (totalSentences <= maxOut) return { selected: sentences, totalSentences, totalWords };

  // --- 1. Global word frequency (TF proxy) ---
  const wordFreq = new Map<string, number>();
  for (const s of sentences) {
    for (const w of tokenize(s)) {
      wordFreq.set(w, (wordFreq.get(w) ?? 0) + 1);
    }
  }

  // --- 2. Document frequency (for IDF) ---
  const docFreq = new Map<string, number>();
  for (const s of sentences) {
    for (const w of new Set(tokenize(s))) {
      docFreq.set(w, (docFreq.get(w) ?? 0) + 1);
    }
  }

  const idf = (w: string) =>
    Math.log((totalSentences + 1) / ((docFreq.get(w) ?? 0) + 1));

  // --- 3. Score each sentence ---
  const scores = sentences.map((s, idx) => {
    const words = tokenize(s);
    if (words.length < 3) return { idx, score: 0 };   // skip tiny fragments
    const raw = words.reduce((sum, w) => {
      const tf = (wordFreq.get(w) ?? 0) / totalSentences;
      return sum + tf * idf(w);
    }, 0);
    // Normalize by sentence length to avoid bias toward long sentences
    return { idx, score: raw / words.length };
  });

  // --- 4. Pick top N, restore original order ---
  const topIndices = [...scores]
    .sort((a, b) => b.score - a.score)
    .slice(0, maxOut)
    .map(x => x.idx)
    .sort((a, b) => a - b);

  return { selected: topIndices.map(i => sentences[i]), totalSentences, totalWords };
}

/** Choose how many sentences to extract based on document length. */
export function pickTopN(sentenceCount: number): number {
  if (sentenceCount <= 15)  return sentenceCount;       // short doc — keep all
  if (sentenceCount <= 50)  return 8;
  if (sentenceCount <= 150) return 12;
  return 16;
}
