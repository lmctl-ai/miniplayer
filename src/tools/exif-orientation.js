/** Read the orientation in JPEG APP1/Exif's IFD0. Ignore missing or malformed metadata. */
export function jpegOrientation(bytes) {
  for (let at = 2; bytes[at] === 0xff;) {
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xda || marker === 0xd9 || at + 4 > bytes.length) break;
    const size = bytes.readUInt16BE(at + 2);
    const end = at + 2 + size;
    if (size < 2 || end > bytes.length) break;
    if (marker === 0xe1 && bytes.toString('latin1', at + 4, Math.min(at + 10, end)) === 'Exif\0\0') {
      const orientation = tiffOrientation(bytes.subarray(at + 10, end));
      if (orientation) return orientation;
    }
    at = end;
  }
  return 1;
}

function tiffOrientation(bytes) {
  const order = bytes.toString('ascii', 0, 2);
  if (bytes.length < 8 || (order !== 'II' && order !== 'MM')) return;
  const short = (at) => order === 'II' ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  const long = (at) => order === 'II' ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  const offset = long(4);
  if (short(2) !== 42 || offset < 8 || offset + 2 > bytes.length) return;
  const count = short(offset);
  for (let i = 0, at = offset + 2; i < count && at + 12 <= bytes.length; i += 1, at += 12) {
    // Orientation: one SHORT, stored inline rather than at an offset.
    if (short(at) !== 0x0112 || short(at + 2) !== 3 || long(at + 4) !== 1) continue;
    const value = short(at + 8);
    if (value >= 1 && value <= 8) return value;
  }
}

/** Remap resized RGBA pixels to their display orientation (including EXIF's mirrored cases). */
export function orientPixels(pixels, width, height, orientation) {
  const right = width - 1;
  const bottom = (height - 1) * width;
  // First source pixel, source step for a target column, and source step for a target row.
  const [start, dx, dy] = [
    [0, 1, width], [right, -1, width], [bottom + right, -1, -width], [bottom, 1, -width],
    [0, width, 1], [bottom, -width, 1], [bottom + right, -width, -1], [right, width, -1],
  ][orientation - 1];
  const swapped = orientation >= 5;
  const w = swapped ? height : width;
  const h = swapped ? width : height;
  const oriented = new Uint8Array(pixels.length);
  const from = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
  const to = new Uint32Array(oriented.buffer);
  for (let y = 0, out = 0; y < h; y += 1) {
    for (let x = 0, at = start + y * dy; x < w; x += 1, at += dx) to[out++] = from[at];
  }
  return oriented;
}
