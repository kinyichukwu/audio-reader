import type { ChapterInfo } from './types';

export interface Pronunciation {
  term: string;
  spoken: string;
  matchCase: boolean;
}

export const MAX_RULES = 250;
export const MAX_TERM = 80;
export const MAX_SPOKEN = 160;

export function normalizeRules(value: unknown): Pronunciation[] {
  if (!Array.isArray(value)) return [];
  const result: Pronunciation[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item?.term !== 'string' || typeof item.spoken !== 'string') continue;
    const term = item.term.trim().normalize();
    const spoken = item.spoken.trim();
    if (!term || !spoken || term.length > MAX_TERM || spoken.length > MAX_SPOKEN) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ term, spoken, matchCase: item.matchCase === true });
    if (result.length >= MAX_RULES) break;
  }
  return result;
}

/** Apply literal whole terms in a single pass. Substitutions never feed another rule. */
export function buildPronouncer(rules: Pronunciation[]): (text: string) => string {
  if (!rules.length) return text => text;
  const ordered = [...rules].sort((a, b) => b.term.length - a.term.length);
  const dictionary = new Map(ordered.map(rule => [rule.term.toLowerCase(), rule]));
  const terms = ordered.map(rule => rule.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const word = '[\\p{L}\\p{M}\\p{N}_]';
  const matcher = new RegExp(`(?<!${word})(?:${terms.join('|')})(?!${word})`, 'giu');
  return text => text.normalize().replace(matcher, match => {
    const rule = dictionary.get(match.toLowerCase());
    return rule && (!rule.matchCase || rule.term === match) ? rule.spoken : match;
  });
}

/** Keep chapter offsets tied to exactly the text that will be synthesized. */
export function prepareNarration(
  chunks: string[],
  rules: Pronunciation[],
  chapters?: ChapterInfo[],
) {
  const pronounce = buildPronouncer(rules);
  const starts = new Map(chapters?.map(chapter => [chapter.startIndex, chapter.title]));
  const markers: Array<{ title: string; startOffset: number }> = [];
  const sentences: string[] = [];
  let offset = 0;
  chunks.forEach((chunk, i) => {
    const sentence = pronounce(chunk).replace(/\s+/g, ' ').trim();
    const title = starts.get(i);
    if (title) markers.push({ title, startOffset: offset });
    if (!sentence) return;
    sentences.push(sentence);
    offset += sentence.length + 1;
  });
  return { sentences, chapters: markers, text: sentences.join(' ') };
}

/** Keep unusually long passages below the model's input limit where possible. */
export function splitLongPassage(text: string, maxLength = 360): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf(' ', maxLength);
    if (cut < maxLength / 2) cut = maxLength;
    // A hard split in a very long identifier must preserve surrogate pairs.
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}
