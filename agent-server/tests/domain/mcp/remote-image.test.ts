import { test } from 'vitest';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import {
  estimateImageTokens, fitImageDimensions, IMAGE_MAX_BASE64_BYTES, IMAGE_MAX_LONG_SIDE, IMAGE_MAX_PIXELS, processImage,
} from '../../../src/domain/mcp/tools/remote-image.js';

async function png(width: number, height: number): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .png().toBuffer();
  return buffer.toString('base64');
}

test('an image costs about width × height / 750 tokens, whatever its file size', () => {
  assert.equal(estimateImageTokens(1000, 750), 1000);
  assert.equal(estimateImageTokens(1092, 1092), Math.ceil(1092 * 1092 / 750));
  assert.equal(estimateImageTokens(0, 100), null);
});

test('dimensions are kept within both limits and scaled down to fit them otherwise', () => {
  assert.deepEqual(fitImageDimensions(1000, 1000), { width: 1000, height: 1000 }, 'within 1568px and 1.15MP');
  const wide = fitImageDimensions(3000, 600);
  assert.ok(wide.width <= IMAGE_MAX_LONG_SIDE && wide.width * wide.height <= IMAGE_MAX_PIXELS);
  assert.equal(wide.width, IMAGE_MAX_LONG_SIDE, 'the long edge binds for a wide strip');
  const square = fitImageDimensions(1400, 1400);
  assert.ok(square.width * square.height <= IMAGE_MAX_PIXELS, 'the area binds for a big square');
  assert.ok(square.width > 1000, 'and only as far as it has to');
  const screenshot = fitImageDimensions(2880, 1800);
  assert.ok(screenshot.width <= IMAGE_MAX_LONG_SIDE && screenshot.width * screenshot.height <= IMAGE_MAX_PIXELS);
});

test('a screenshot within the limits goes through untouched, however many bytes it has', async () => {
  // Noise compresses badly: a ~1.4MB PNG at 1000×500, which the old byte-count estimate called
  // ~230k tokens and squashed; it costs ~667.
  const noise = await sharp(randomBytes(1000 * 500 * 3), { raw: { width: 1000, height: 500, channels: 3 } }).png().toBuffer();
  const data = noise.toString('base64');
  const out = await processImage(data, 'image/png', 1000, 500);
  assert.equal(out.data, data);
  assert.equal(out.mimeType, 'image/png');
  assert.deepEqual([out.width, out.height, out.tokens], [1000, 500, 667]);
});

test('a large image is resized to the limits and its token figure follows the new size', async () => {
  const out = await processImage(await png(3000, 2000), 'image/png', 3000, 2000);
  assert.ok(out.width <= IMAGE_MAX_LONG_SIDE && out.width * out.height <= IMAGE_MAX_PIXELS);
  assert.equal(out.mimeType, 'image/png');
  const meta = await sharp(Buffer.from(out.data, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height], [out.width, out.height]);
  assert.equal(out.tokens, estimateImageTokens(out.width, out.height));
});

test('only an image over the 5MB limit is recompressed', async () => {
  // RGBA noise within both size limits, whose PNG is still over the API's byte limit.
  const huge = await sharp(randomBytes(1200 * 900 * 4), { raw: { width: 1200, height: 900, channels: 4 } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(Math.ceil(huge.length / 3) * 4 > IMAGE_MAX_BASE64_BYTES, 'fixture is over the limit');
  const shrunk = await processImage(huge.toString('base64'), 'image/png', 1200, 900);
  assert.equal(shrunk.mimeType, 'image/jpeg');
  assert.ok(shrunk.data.length <= IMAGE_MAX_BASE64_BYTES);
  assert.deepEqual([shrunk.width, shrunk.height], [1200, 900], 'quality goes before pixels');
  assert.equal(shrunk.tokens, estimateImageTokens(1200, 900));
});

test('without sharp an image passes through with the estimate from the reported size', async () => {
  const out = await processImage('abcd', 'image/png', 1500, 1500, null);
  assert.deepEqual(out, { data: 'abcd', mimeType: 'image/png', width: 1500, height: 1500, tokens: 3000 });
});
