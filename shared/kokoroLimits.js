/**
 * kokoro-js 1.2.1 calls tokenizer(phonemes, {truncation:true}) and then
 * generate_from_ids(). A character cap alone loses speech when numbers and
 * acronyms expand to more than 510 tokens. Preserve its frontend and voices,
 * but give each model call a complete sequence with its own boundary tokens.
 * The adapter belongs to one model instance. No global patches or shared
 * mutable state across concurrent requests.
 */
export function withKokoroLimits(engine) {
  if (typeof engine.tokenizer !== 'function' || typeof engine.generate_from_ids !== 'function') {
    return engine;
  }
  function tokenize(phonemes, options) {
    const tokens = engine.tokenizer(phonemes, { ...options, truncation: false });
    if (tokens.input_ids.dims.at(-1) <= 512) return [tokens.input_ids];
    if (phonemes.length < 2) throw new Error('Speech token limit exceeded.');
    // Divide the phonemes, not the source text. Splitting a number before
    // pronunciation would change the number being read.
    const middle = Math.floor(phonemes.length / 2);
    const space = phonemes.lastIndexOf(' ', middle);
    let cut = space >= middle / 2 && space > 0 ? space + 1 : middle;
    if (/[\uD800-\uDBFF]/.test(phonemes[cut - 1])) cut++;
    if (cut >= phonemes.length) throw new Error('Unable to split this speech input.');
    return [
      ...tokenize(phonemes.slice(0, cut), options),
      ...tokenize(phonemes.slice(cut), options),
    ];
  }

  const reader = Object.create(engine);
  reader.tokenizer = (phonemes, options) => ({ input_ids: tokenize(phonemes, options) });
  reader.generate_from_ids = async (sequences, options) => {
    // Keep the public generate_from_ids(tensor, ...) path working as well.
    if (!Array.isArray(sequences)) return engine.generate_from_ids(sequences, options);
    const first = await engine.generate_from_ids(sequences[0], options);
    if (sequences.length === 1) return first;
    const parts = [first.audio];
    for (const ids of sequences.slice(1)) {
      const part = await engine.generate_from_ids(ids, options);
      parts.push(part.audio);
    }
    const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.length;
    }
    first.audio = joined;
    return first;
  };
  return reader;
}
