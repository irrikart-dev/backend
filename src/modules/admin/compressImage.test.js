// node --test src/modules/admin/compressImage.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { compressImage } from './admin.service.js';

test('large photo is shrunk to a 1600px WebP', async () => {
  const noisy = Buffer.alloc(3000 * 2000 * 3).map(() => Math.random() * 256);
  const png = await sharp(noisy, { raw: { width: 3000, height: 2000, channels: 3 } }).png().toBuffer();

  const out = await compressImage(png, 'image/png');
  const meta = await sharp(out.buffer).metadata();

  assert.equal(out.mimeType, 'image/webp');
  assert.equal(meta.width, 1600);
  assert.ok(out.buffer.length < png.length);
});

test('keeps the original when WebP would be larger', async () => {
  const tiny = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#fff' } }).png().toBuffer();
  const out = await compressImage(tiny, 'image/png');
  assert.ok(out.buffer.length <= tiny.length);
});

test('rejects bytes that are not an image', async () => {
  await assert.rejects(compressImage(Buffer.from('not an image'), 'image/jpeg'));
});
