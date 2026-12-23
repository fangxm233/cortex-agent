// Image reads for remote_read: fit an image to what the model actually sees, and say what it costs.
//
// Claude bills an image by its pixels (about width × height / 750 tokens) and downsizes anything
// whose long edge is over 1568px or whose area is over ~1.15 megapixels before the model sees it. So
// an image within both limits goes through untouched — its file size does not matter to the token
// count — and a larger one is resized to fit them here, which saves the upload without losing
// anything the model would have seen. The API's 5MB-per-image limit is a separate, byte-size check:
// only an image still over it is recompressed.

// sharp — optional image processing; without it an image passes through as read.
let sharpModule: typeof import('sharp').default | null = null;
try {
  sharpModule = (await import('sharp')).default;
} catch {
  // sharp not installed — image reads will pass through raw base64
}

/** The long edge past which Claude downsizes an image. */
export const IMAGE_MAX_LONG_SIDE = 1568;
/** The area past which Claude downsizes an image (≈1.15 megapixels). */
export const IMAGE_MAX_PIXELS = 1_150_000;
/** The API's limit on one image, counted on the base64 payload it is sent as. */
export const IMAGE_MAX_BASE64_BYTES = 5 * 1024 * 1024;
const PIXELS_PER_TOKEN = 750;
/** Formats the API accepts as they are. */
const API_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** The tokens an image of these dimensions costs; null when they are unknown. */
export function estimateImageTokens(width: number, height: number): number | null {
  if (!(width > 0) || !(height > 0)) return null;
  return Math.ceil((width * height) / PIXELS_PER_TOKEN);
}

/** The dimensions an image is shown to the model at: unchanged within both limits, else scaled
 *  down (never up) until both hold. */
export function fitImageDimensions(width: number, height: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width, height };
  const scale = Math.min(
    1,
    IMAGE_MAX_LONG_SIDE / Math.max(width, height),
    Math.sqrt(IMAGE_MAX_PIXELS / (width * height)),
  );
  if (scale >= 1) return { width, height };
  const sized = (round: (n: number) => number) => ({
    width: Math.max(1, Math.min(IMAGE_MAX_LONG_SIDE, round(width * scale))),
    height: Math.max(1, Math.min(IMAGE_MAX_LONG_SIDE, round(height * scale))),
  });
  // Rounding to the nearest pixel can overshoot the area by a hair; rounding down never does.
  const nearest = sized(Math.round);
  return nearest.width * nearest.height <= IMAGE_MAX_PIXELS ? nearest : sized(Math.floor);
}

export interface ProcessedImage {
  data: string;
  mimeType: string;
  width: number;
  height: number;
  /** What the image costs the model, from its final dimensions; null when they are unknown. */
  tokens: number | null;
}

type SharpFactory = NonNullable<typeof sharpModule>;

async function encode(
  sharp: SharpFactory, input: Buffer, mimeType: string, size: { width: number; height: number } | null,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const pipeline = size ? sharp(input).resize(size.width, size.height, { fit: 'inside', withoutEnlargement: true }) : sharp(input);
  if (mimeType === 'image/png' || mimeType === 'image/gif') {
    return { buffer: await pipeline.png({ compressionLevel: 6 }).toBuffer(), mimeType: 'image/png' };
  }
  if (mimeType === 'image/webp') return { buffer: await pipeline.webp({ quality: 85 }).toBuffer(), mimeType };
  return { buffer: await pipeline.jpeg({ quality: 85 }).toBuffer(), mimeType: 'image/jpeg' };
}

/** Recompress an image that is over the API's byte limit: JPEG at falling quality, then smaller. */
async function underByteLimit(
  sharp: SharpFactory, input: Buffer, size: { width: number; height: number },
): Promise<{ buffer: Buffer; width: number; height: number }> {
  let last: { buffer: Buffer; width: number; height: number } | null = null;
  for (const scale of [1, 0.75, 0.5, 0.35]) {
    const width = Math.max(1, Math.round(size.width * scale));
    const height = Math.max(1, Math.round(size.height * scale));
    for (const quality of [80, 65, 50, 35]) {
      const buffer = await sharp(input)
        .resize(width, height, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer();
      last = { buffer, width, height };
      if (base64Length(buffer.length) <= IMAGE_MAX_BASE64_BYTES) return last;
    }
  }
  return last!;
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

export async function processImage(
  rawBase64: string,
  mimeType: string,
  origWidth?: number,
  origHeight?: number,
  sharp: SharpFactory | null = sharpModule,
): Promise<ProcessedImage> {
  if (!sharp) {
    const width = origWidth || 0;
    const height = origHeight || 0;
    return { data: rawBase64, mimeType, width, height, tokens: estimateImageTokens(width, height) };
  }
  const input = Buffer.from(rawBase64, 'base64');
  const meta = await sharp(input).metadata();
  const width = meta.width || origWidth || 0;
  const height = meta.height || origHeight || 0;
  const fitted = fitImageDimensions(width, height);
  const resize = fitted.width !== width || fitted.height !== height;

  // Within the limits and in a format the API takes: send the bytes as they are.
  let out: { buffer: Buffer; mimeType: string } = !resize && API_IMAGE_TYPES.has(mimeType)
    ? { buffer: input, mimeType }
    : await encode(sharp, input, mimeType, resize ? fitted : null);
  let size = fitted;
  if (base64Length(out.buffer.length) > IMAGE_MAX_BASE64_BYTES) {
    const small = await underByteLimit(sharp, input, fitted);
    out = { buffer: small.buffer, mimeType: 'image/jpeg' };
    const finalMeta = await sharp(small.buffer).metadata();
    size = { width: finalMeta.width || small.width, height: finalMeta.height || small.height };
  }
  const data = out.buffer === input ? rawBase64 : out.buffer.toString('base64');
  return { data, mimeType: out.mimeType, ...size, tokens: estimateImageTokens(size.width, size.height) };
}
