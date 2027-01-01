import { open, readFile } from 'node:fs/promises';

import { jpegOrientation, orientPixels } from './exif-orientation.js';
import { MAX_BYTES, MAX_LINES, formatSize, headLines } from './truncate.js';

const MAX_IMAGE_BASE64 = 4.5 * 1024 * 1024;
const INLINE_IMAGE_SIDE = 1600;
// Bound the work of decoding untrusted images, including highly compressed inputs.
const MAX_DECODE_PIXELS = 32_000_000;
// Phone cameras write JPEGs of 48 to 50 megapixels.
const MAX_DECODE_JPEG_PIXELS = 52_000_000;
const MAX_DECODE_BYTES = 64 * 1024 * 1024;
// A provider that refuses an image refuses every later request of the session too. Anthropic takes at most 8000 pixels a
// side, OpenAI 30000 patches of 32 pixels.
const MAX_IMAGE_SIDE = 8000;
const MAX_IMAGE_PATCHES = 30_000;

/** The image type by content, ignoring the file name. */
export function imageType(bytes) {
  const ascii = (at, text) => bytes.subarray(at, at + text.length).toString('latin1') === text;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) return 'image/jpeg';
  if (ascii(0, '\x89PNG\r\n\x1a\n') && ascii(12, 'IHDR')) return 'image/png';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  // The file size in the header, one colour plane.
  if (ascii(0, 'BM') && bytes.length >= 30 && bytes.readUInt32LE(14) >= 40 && bytes.readUInt32LE(14) <= 124 && bytes.readUInt16LE(26) === 1) return 'image/bmp';
  // An ISO media file: phones write HEIC, cameras and browsers AVIF. Neither can be decoded here or sent to a model.
  // The first box is far below 64 KB, so its size starts with two zero bytes; text does not.
  if (ascii(0, '\0\0') && ascii(4, 'ftyp')) {
    const brand = bytes.toString('latin1', 8, 12);
    if (['avif', 'avis'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
  }
  return null;
}

/** [width, height] from the header, or null when it cannot be read. */
export function imageSize(bytes, type) {
  try {
    if (type === 'image/png') return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    if (type === 'image/gif') return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
    if (type === 'image/webp') {
      const format = bytes.toString('latin1', 12, 16);
      if (format === 'VP8X') return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
      if (format === 'VP8L') return [(bytes.readUInt32LE(21) & 0x3fff) + 1, ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1];
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    }
    if (type === 'image/bmp') return [bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22))];
    // JPEG: skip the segments before the frame header.
    for (let at = 2; bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  } catch { /* cut off */ }
  return null;
}

function isOpaque(pixels) {
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return false;
  return true;
}

function encodePreview(image, opaque) {
  const png = image.get_bytes();
  let data = png;
  let mimeType = 'image/png';
  const maxBytes = MAX_IMAGE_BASE64 * 3 / 4;
  if (opaque) {
    try {
      let jpeg = image.get_bytes_jpeg(85);
      if (Math.min(png.length, jpeg.length) > maxBytes) jpeg = image.get_bytes_jpeg(60);
      if (jpeg.length < png.length) { data = jpeg; mimeType = 'image/jpeg'; }
    } catch { /* The PNG may still fit. */ }
  }
  return data.length <= maxBytes ? { data: Buffer.from(data).toString('base64'), mimeType } : null;
}

async function previewImage(bytes, mimeType, width, height) {
  if (width <= 0 || height <= 0 || width * height > (mimeType === 'image/jpeg' ? MAX_DECODE_JPEG_PIXELS : MAX_DECODE_PIXELS) || bytes.length > MAX_DECODE_BYTES) return null;
  try {
    // This entry point embeds its WASM, so standalone Bun builds need no sidecar file.
    const { PhotonImage, resize, SamplingFilter } = await import('@cf-wasm/photon/node');
    const original = PhotonImage.new_from_byteslice(bytes);
    let preview, oriented;
    try {
      if (original.get_width() !== width || original.get_height() !== height) return null;
      const scale = Math.min(1, INLINE_IMAGE_SIDE / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      if (scale < 1) preview = resize(original, w, h, SamplingFilter.Triangle);
      const image = preview ?? original;
      const jpeg = mimeType === 'image/jpeg';
      const orientation = jpeg ? jpegOrientation(bytes) : 1;
      const swapped = orientation >= 5;
      const [displayWidth, displayHeight] = swapped ? [h, w] : [w, h];
      if (orientation !== 1) {
        oriented = new PhotonImage(orientPixels(image.get_raw_pixels(), w, h, orientation), displayWidth, displayHeight);
      }
      const opaque = jpeg || isOpaque(original.get_raw_pixels());
      const encoded = encodePreview(oriented ?? image, opaque);
      return encoded && { ...encoded, displayWidth, displayHeight, swapped };
    } finally {
      oriented?.free();
      preview?.free();
      original.free();
    }
  } catch { return null; }
}

async function readImage(path, mimeType, shown) {
  const attached = (text, data, type) => ({ content: [{ type: 'text', text }, { type: 'image', data, mimeType: type }] });
  const omitted = (note, why) => ({ content: [{ type: 'text', text: `${note}\n[Image omitted: ${why}]` }] });
  if (mimeType === 'image/heic' || mimeType === 'image/avif') {
    return omitted(`Read image file ${shown} [${mimeType}]`, 'models do not take this format. Use bash to convert it to JPEG, for example with magick, heif-convert, ffmpeg or (macOS) sips, and read that.');
  }
  const bytes = await readFile(path);
  const [width, height] = imageSize(bytes, mimeType) ?? [0, 0];
  const swapped = mimeType === 'image/jpeg' && jpegOrientation(bytes) >= 5;
  const [displayWidth, displayHeight] = swapped ? [height, width] : [width, height];
  const dimensions = displayWidth > 0 && displayHeight > 0 ? `, ${displayWidth}x${displayHeight}` : '';
  const note = `Read image file ${shown} [${mimeType}${dimensions}]`;
  const bmp = mimeType === 'image/bmp';
  const oversized = Math.max(width, height) > INLINE_IMAGE_SIDE;
  if (bmp || oversized) {
    const preview = await previewImage(bytes, mimeType, width, height);
    if (preview) {
      const original = preview.swapped ? `${height}x${width}` : `${width}x${height}`;
      const format = preview.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG';
      const change = oversized
        ? `Resized from ${original} to ${preview.displayWidth}x${preview.displayHeight} pixels. Use bash to crop the original and read the crop if you need more detail.`
        : `Converted ${original} BMP to ${format}.`;
      return attached(`${note}\n[${change}]`, preview.data, preview.mimeType);
    }
  }
  if (bmp) return omitted(note, 'could not be converted to a supported inline image format.');
  if (Math.max(width, height) > MAX_IMAGE_SIDE || Math.ceil(width / 32) * Math.ceil(height / 32) > MAX_IMAGE_PATCHES) {
    return omitted(note, `${width}x${height} pixels is too large for the model. Make a smaller copy or crop it, and read that.`);
  }
  const data = bytes.toString('base64');
  if (data.length > MAX_IMAGE_BASE64) return omitted(note, `larger than the ${formatSize(MAX_IMAGE_BASE64)} inline image size limit.`);
  return attached(note, data, mimeType);
}

/** Lines start..end of an open file, holding only what can be shown, plus the file's line count. */
async function readLines(handle, size, start, end, maxBytes, signal) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const kept = [];
  let keptBytes = 0;
  let line = 0;
  let current = '';
  let currentBytes = 0;
  const wanted = () => line >= start && line < end && kept.length <= MAX_LINES && keptBytes <= maxBytes;
  const add = (text) => {
    if (!wanted()) return;
    if (currentBytes <= maxBytes) current += text;
    currentBytes += Buffer.byteLength(text);
  };
  const finish = () => {
    if (wanted()) { kept.push({ text: current, bytes: currentBytes }); keptBytes += currentBytes + 1; }
    current = '';
    currentBytes = 0;
    line += 1;
  };
  // Stop where the file ended when it was opened; /proc files report size 0 and are read to their end.
  const stream = handle.createReadStream({ start: 0, ...(size > 0 ? { end: size - 1 } : {}), autoClose: false, signal });
  const feed = (text) => {
    const parts = text.split('\n');
    parts.forEach((part, i) => { add(part); if (i < parts.length - 1) finish(); });
  };
  for await (const chunk of stream) feed(decoder.decode(chunk, { stream: true }));
  feed(decoder.decode());
  finish();
  return { kept, total: line };
}

export const read = {
  name: 'read',
  description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
      offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
      limit: { type: 'number', description: 'Maximum number of lines to read' },
    },
    required: ['path'],
  },
  snippet: 'Read file contents',
  guidelines: ['Use read to examine files instead of cat or sed.'],
  async execute({ path: shown, offset, limit }, { path, signal, maxBytes = MAX_BYTES }) {
    const handle = await open(path, 'r');
    try {
      const stats = await handle.stat();
      if (stats.isDirectory()) throw new Error('EISDIR: illegal operation on a directory, read');
      if (!stats.isFile()) throw new Error(`${shown} is not a regular file`);
      const sniff = Buffer.alloc(4100);
      const { bytesRead } = await handle.read(sniff, 0, sniff.length, 0);
      const type = imageType(sniff.subarray(0, bytesRead));
      if (type) return await readImage(path, type, shown);

      const start = offset ? Math.max(0, Math.trunc(offset) - 1) : 0;
      const end = limit === undefined ? Infinity : start + Math.max(0, Math.trunc(limit));
      const { kept, total } = await readLines(handle, stats.size, start, end, maxBytes, signal);
      if (start >= total) throw new Error(`Offset ${offset} is beyond end of file (${total} lines total)`);
      const reply = (text, truncated) => ({ content: [{ type: 'text', text }], ...(truncated ? { details: { truncation: { truncated, totalLines: total } } } : {}) });
      if (kept[0]?.bytes > maxBytes) {
        return reply(`[Line ${start + 1} is ${formatSize(kept[0].bytes)}, exceeds ${formatSize(maxBytes)} limit. Use bash: sed -n '${start + 1}p' ${shown} | head -c ${maxBytes}]`, 'bytes');
      }
      const { lines, by } = headLines(kept.map((item) => item.text), maxBytes);
      const text = lines.join('\n');
      const last = start + lines.length;
      if (by) return reply(`${text}\n\n[Showing lines ${start + 1}-${last} of ${total}${by === 'bytes' ? ` (${formatSize(maxBytes)} limit)` : ''}. Use offset=${last + 1} to continue.]`, by);
      if (end < total) return reply(`${text}\n\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]`);
      return reply(text);
    } finally { await handle.close(); }
  },
};
