// Output limits shared by the tools: whole lines, 2000 lines or 50 KB, whichever comes first.
export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024;

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** The first whole lines that fit. `by` says which limit stopped it, or null. */
export function headLines(lines, maxBytes = MAX_BYTES) {
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (i >= MAX_LINES) return { lines: lines.slice(0, i), by: 'lines' };
    bytes += Buffer.byteLength(lines[i]) + (i > 0 ? 1 : 0);
    if (bytes > maxBytes) return { lines: lines.slice(0, i), by: 'bytes' };
  }
  return { lines, by: null };
}

/** The last whole lines that fit, or the end of the last line when that alone is too long. */
export function tailLines(text, maxBytes = MAX_BYTES) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (kept.length >= MAX_LINES) return { lines: kept, by: 'lines' };
    const separator = kept.length > 0 ? 1 : 0;
    const size = Buffer.byteLength(lines[i]) + separator;
    if (bytes + size > maxBytes) {
      if (kept.some((line) => line.trim())) return { lines: kept, by: 'bytes' };
      const raw = Buffer.from(lines[i]);
      let start = raw.length - (maxBytes - bytes - separator);
      while (start < raw.length && (raw[start] & 0xc0) === 0x80) start += 1; // not inside a character
      return { lines: [raw.subarray(start).toString('utf8'), ...kept], by: 'bytes', partial: true };
    }
    bytes += size;
    kept.unshift(lines[i]);
  }
  return { lines: kept, by: null };
}
