// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { withKokoroLimits } from '../shared/kokoroLimits.js';

describe('Kokoro input length', () => {
  it('retains every phoneme including expanded numbers and unbroken passages', async () => {
    const calls = [];
    const engine = withKokoroLimits({
      tokenizer(s, { truncation }) {
        const text = truncation ? s.slice(0, 510) : s;
        return { input_ids: { text, dims: [1, text.length + 2] } };
      },
      async generate_from_ids(ids, options) {
        calls.push({ ...ids, ...options });
        return { audio: Float32Array.from(ids.text, c => c.charCodeAt(0)), sampling_rate: 24000 };
      },
    });
    for (const text of ['a'.repeat(510), 'a'.repeat(511), 'twelve hundred '.repeat(171)]) {
      calls.length = 0;
      const { input_ids } = engine.tokenizer(text, { truncation: true });
      const output = await engine.generate_from_ids(input_ids, { speed: 1.25 });
      expect(String.fromCharCode(...output.audio)).toBe(text);
      expect(calls.every(c => c.dims[1] <= 512 && c.speed === 1.25)).toBe(true);
      expect(calls.length === 1).toBe(text.length <= 510);
    }
  });
});
