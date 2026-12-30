// @vitest-environment node
import express from 'express';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOcrRouter, detectOcrEngine, parseTesseractTsv } from './ocr-router.js';

let server;
async function start(engine) {
  const app = express();
  app.use('/api/ocr-page', createOcrRouter(engine));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (body, type = 'image/png') => fetch(
    `http://127.0.0.1:${server.address().port}/api/ocr-page`,
    { method: 'POST', body, headers: { 'Content-Type': type } },
  );
}

afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
});

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

describe('local OCR endpoint', () => {
  it('converts Tesseract top-left word boxes into normalized PDF coordinates', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '4\t1\t1\t1\t1\t0\t15\t24\t32\t10\t-1\t',
      '5\t1\t1\t1\t1\t1\t10\t15\t30\t10\t95\tHello',
      '5\t1\t1\t1\t1\t2\t41\t18\t29\t6\t95\tworld!',
      '5\t1\t1\t1\t1\t3\t1000\t15\t30\t10\t95\tOff-page',
    ].join('\n');
    expect(parseTesseractTsv(tsv, { width: 200, height: 100 })).toEqual([
      { x: 0.05, y: 0.75, width: 0.3, height: 0.1, str: 'Hello world!' },
    ]);
  });

  it('rejects disabled OCR, non-PNG bodies and huge image dimensions', async () => {
    const disabled = await detectOcrEngine('off');
    expect(disabled).toBeNull();
    const postDisabled = await start(disabled);
    expect((await postDisabled(png)).status).toBe(503);
    await new Promise(resolve => server.close(resolve));

    const recognize = vi.fn();
    const post = await start({ recognize });
    expect((await post(png, 'image/jpeg')).status).toBe(415);
    expect((await post('not an image')).status).toBe(400);
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(3000, 16);
    oversized.writeUInt32BE(3000, 20);
    expect((await post(oversized)).status).toBe(400);
    expect(recognize).not.toHaveBeenCalled();
  });

  it('passes page bytes directly to the engine and hides internal OCR errors', async () => {
    const items = [{ str: 'Private text', x: 0, y: 0, width: 1, height: 1 }];
    const recognize = vi.fn().mockResolvedValueOnce(items).mockRejectedValueOnce(new Error('internal path'));
    const post = await start({ recognize });
    const response = await post(png);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ items });
    expect(recognize).toHaveBeenCalledWith(png, { width: 1, height: 1 }, expect.any(AbortSignal));
    const failed = await post(png);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain('internal path');
  });
});
