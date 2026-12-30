import { open, readFile } from 'node:fs/promises';

import { MAX_BYTES, MAX_LINES, formatSize, headLines } from './truncate.js';

const MAX_IMAGE_BASE64 = 4.5 * 1024 * 1024;

/** The image type by content, ignoring the file name. */
export function imageType(bytes) {
  const ascii = (at, text) => bytes.subarray(at, at + text.length).toString('latin1') === text;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) return 'image/jpeg';
  if (ascii(0, '\x89PNG\r\n\x1a\n') && ascii(12, 'IHDR')) return 'image/png';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  // The file size in the header, one colour plane.
  if (ascii(0, 'BM') && bytes.length >= 30 && bytes.readUInt32LE(14) >= 40 && bytes.readUInt32LE(14) <= 124 && bytes.readUInt16LE(26) === 1) return 'image/bmp';
  return null;
}

async function readImage(path, mimeType, shown) {
  const note = `Read image file ${shown} [${mimeType}]`;
  const omitted = (why) => ({ content: [{ type: 'text', text: `${note}\n[Image omitted: ${why}]` }] });
  if (mimeType === 'image/bmp') return omitted('could not be converted to a supported inline image format.');
  const data = (await readFile(path)).toString('base64');
  if (data.length > MAX_IMAGE_BASE64) return omitted(`larger than the ${formatSize(MAX_IMAGE_BASE64)} inline image size limit.`);
  return { content: [{ type: 'text', text: note }, { type: 'image', data, mimeType }] };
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
