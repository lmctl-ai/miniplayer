import './isolate.js';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PhotonImage, resize, SamplingFilter } from '@cf-wasm/photon/node';

import { createTools, toolArguments } from '../src/tools/index.js';
import { resolveToolPath } from '../src/tools/paths.js';
import { imageSize } from '../src/tools/read.js';

const windows = process.platform === 'win32';
const tools = Object.fromEntries(createTools().map((tool) => [tool.name, tool]));

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'miniplayer-tools-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = async (name, input, extra = {}) => {
    const args = toolArguments(tools[name], { name, arguments: input });
    const path = args.path === undefined ? undefined : await resolveToolPath(args.path, cwd);
    return tools[name].execute(args, { cwd, path, env: process.env, ...extra });
  };
  const text = async (...args) => (await run(...args)).content[0].text;
  const file = (name, content) => { writeFileSync(join(cwd, name), content); return join(cwd, name); };
  return { cwd, run, text, file };
}

test('read: whole file, offset, limit and errors', async (t) => {
  const { text, file, run } = setup(t);
  file('a.txt', 'one\ntwo\nthree\n');
  assert.equal(await text('read', { path: 'a.txt' }), 'one\ntwo\nthree\n');
  assert.equal(await text('read', { path: 'a.txt', offset: 3 }), 'three\n');
  assert.equal(await text('read', { path: 'a.txt', limit: '2' }), 'one\ntwo\n\n[2 more lines in file. Use offset=3 to continue.]');
  assert.equal(await text('read', { path: 'a.txt', offset: 2, limit: 1 }), 'two\n\n[2 more lines in file. Use offset=3 to continue.]');
  await assert.rejects(run('read', { path: 'a.txt', offset: 9 }), /Offset 9 is beyond end of file \(4 lines total\)/);
  await assert.rejects(run('read', { path: 'missing' }), /ENOENT/);
  await assert.rejects(run('read', { path: '.' }), /EISDIR/);
  file('empty', '');
  assert.equal(await text('read', { path: 'empty' }), '');
});

test('read: line, byte and single-line limits', async (t) => {
  const { text, file } = setup(t);
  file('lines', Array.from({ length: 3000 }, (_, i) => `l${i + 1}`).join('\n'));
  assert.match(await text('read', { path: 'lines' }), /^l1\n.*l2000\n\n\[Showing lines 1-2000 of 3000\. Use offset=2001 to continue\.\]$/s);
  assert.match(await text('read', { path: 'lines', offset: 2001 }), /^l2001\n.*l3000$/s);
  file('bytes', Array.from({ length: 100 }, () => 'é'.repeat(500)).join('\n'));
  const cut = await text('read', { path: 'bytes' });
  assert.match(cut, /\[Showing lines 1-51 of 100 \(50\.0KB limit\)\. Use offset=52 to continue\.\]$/);
  assert.match(await text('read', { path: 'bytes', offset: 52 }), /^é+\n/);
  file('long', `x\n${'y'.repeat(200_000)}\nz`);
  assert.equal(await text('read', { path: 'long', offset: 2 }), "[Line 2 is 195.3KB, exceeds 50.0KB limit. Use bash: sed -n '2p' long | head -c 51200]");
  assert.equal(await text('read', { path: 'long', offset: 3 }), 'z');
  assert.match(await text('read', { path: 'lines' }, { maxBytes: 100 }), /\(100B limit\)/, 'a small model gets less');
});

test('read: images are attached by content, not by name', async (t) => {
  const { run, file } = setup(t);
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1'), Buffer.alloc(40)]);
  file('pic.txt', png);
  assert.deepEqual((await run('read', { path: 'pic.txt' })).content, [
    { type: 'text', text: 'Read image file pic.txt [image/png]' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
  ]);
  file('big.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(4 * 1024 * 1024)]));
  const { content } = await run('read', { path: 'big.gif' });
  assert.equal(content.length, 1);
  assert.match(content[0].text, /\[Image omitted: larger than the 4\.5MB/);
  file('not.png', 'just text');
  assert.equal((await run('read', { path: 'not.png' })).content[0].text, 'just text');
});

test('read: large PNG, JPEG, WebP and GIF files get a 1600px preview', async (t) => {
  const { run, file } = setup(t);
  for (const ext of ['png', 'jpg', 'webp', 'gif']) {
    const name = `wide.${ext}`;
    file(name, readFileSync(new URL(`./fixtures/images/${name}`, import.meta.url)));
    const { content: [note, image] } = await run('read', { path: name });
    assert.match(note.text, /Resized from 2000x16 to 1600x13 pixels.*crop the original/, ext);
    assert.equal(image.mimeType, 'image/png', ext);
    assert.deepEqual(imageSize(Buffer.from(image.data, 'base64'), image.mimeType), [1600, 13], ext);
    if (ext === 'png') {
      file('at-limit.png', Buffer.from(image.data, 'base64'));
      assert.deepEqual((await run('read', { path: 'at-limit.png' })).content, [
        { type: 'text', text: 'Read image file at-limit.png [image/png, 1600x13]' }, image,
      ]);
    }
  }
});

function encodeImage(width, height, pixel, encode) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0, i = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, i += 4) pixel(rgba, i, x, y);
  }
  const image = new PhotonImage(rgba, width, height);
  try { return Buffer.from(encode(image)); } finally { image.free(); }
}

test('read: a noisy 4000x3000 photo attaches as a JPEG even when the PNG exceeds the limit', async (t) => {
  const { run, file } = setup(t);
  let seed = 1;
  const photo = encodeImage(4000, 3000, (rgba, i) => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    rgba[i] = seed; rgba[i + 1] = seed >>> 8; rgba[i + 2] = seed >>> 16; rgba[i + 3] = 255;
  }, (image) => image.get_bytes_jpeg(25));
  const limit = 4.5 * 1024 * 1024 * 3 / 4;
  assert.ok(photo.length > limit);
  const original = PhotonImage.new_from_byteslice(photo);
  const pngPreview = resize(original, 1600, 1200, SamplingFilter.Triangle);
  let pngBytes;
  try { pngBytes = pngPreview.get_bytes().length; } finally { pngPreview.free(); original.free(); }
  assert.ok(pngBytes > limit);
  file('camera.jpg', photo);
  const start = performance.now();
  const { content: [note, image] } = await run('read', { path: 'camera.jpg' });
  const elapsed = performance.now() - start;
  assert.match(note.text, /Resized from 4000x3000 to 1600x1200/);
  assert.equal(image.mimeType, 'image/jpeg');
  const attached = Buffer.from(image.data, 'base64');
  assert.ok(attached.length <= limit);
  assert.deepEqual(imageSize(attached, image.mimeType), [1600, 1200]);
  t.diagnostic(`Photo bytes: ${photo.length} original, ${pngBytes} PNG, ${attached.length} attached; read ${Math.round(elapsed)} ms`);
});

test('read: previews retain alpha instead of choosing JPEG', async (t) => {
  const { run, file } = setup(t);
  file('alpha.png', encodeImage(1800, 20, (rgba, i, x) => {
    rgba[i] = 200; rgba[i + 3] = x < 900 ? 64 : 255;
  }, (image) => image.get_bytes()));
  const { content: [, image] } = await run('read', { path: 'alpha.png' });
  assert.equal(image.mimeType, 'image/png');
  const decoded = PhotonImage.new_from_byteslice(Buffer.from(image.data, 'base64'));
  try { assert.equal(decoded.get_raw_pixels()[3], 64); } finally { decoded.free(); }
});

function withOrientation(jpeg, orientation, little) {
  const app1 = Buffer.alloc(36);
  Buffer.from('ffe10022457869660000', 'hex').copy(app1);
  Buffer.from(little ? '49492a000800000001001201030001000000' : '4d4d002a0000000800010112000300000001', 'hex').copy(app1, 10);
  app1[little ? 28 : 29] = orientation;
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

test('read: all JPEG EXIF orientations are baked into previews, but small originals stay untouched', async (t) => {
  const { run, file } = setup(t);
  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
  const quad = (width) => encodeImage(width, 40, (rgba, i, x, y) => {
    rgba.set([...colors[(x >= width / 2 ? 1 : 0) + (y >= 20 ? 2 : 0)], 255], i);
  }, (image) => image.get_bytes_jpeg(90));
  const jpeg = quad(2000);
  const cornerOrder = ['0123', '1032', '3210', '2301', '0213', '2031', '3120', '1302'];
  for (const [index, corners] of cornerOrder.entries()) {
    const tag = index + 1;
    file('phone.jpg', withOrientation(jpeg, tag, tag % 2 === 0));
    const { content: [note, image] } = await run('read', { path: 'phone.jpg' });
    const [w, h] = tag < 5 ? [1600, 32] : [32, 1600];
    assert.ok(note.text.includes(`Resized from ${tag < 5 ? '2000x40' : '40x2000'} to ${w}x${h}`), note.text);
    assert.deepEqual(imageSize(Buffer.from(image.data, 'base64'), image.mimeType), [w, h]);
    const decoded = PhotonImage.new_from_byteslice(Buffer.from(image.data, 'base64'));
    try {
      const rgba = decoded.get_raw_pixels();
      for (const [corner, [x, y]] of [[4, 4], [w - 5, 4], [4, h - 5], [w - 5, h - 5]].entries()) {
        const offset = (y * w + x) * 4;
        const expected = colors[Number(corners[corner])];
        assert.ok(expected.every((value, channel) => Math.abs(value - rgba[offset + channel]) < 12), `tag ${tag}, corner ${corner}`);
      }
    } finally { decoded.free(); }
  }
  const malformed = withOrientation(jpeg, 6, false);
  malformed.writeUInt32BE(0xffffffff, 16); // IFD0 offset outside EXIF.
  file('broken-exif.jpg', malformed);
  assert.match((await run('read', { path: 'broken-exif.jpg' })).content[0].text, /Resized from 2000x40 to 1600x32/);
  const small = withOrientation(quad(80), 6, true);
  file('small.jpg', small);
  const smallRead = await run('read', { path: 'small.jpg' });
  assert.equal(smallRead.content[0].text, 'Read image file small.jpg [image/jpeg, 40x80]');
  assert.deepEqual(smallRead.content[1], {
    type: 'image', mimeType: 'image/jpeg', data: small.toString('base64'),
  });
});

test('read: unresized PNG, GIF and WebP images report their width and height', async (t) => {
  const { run, file } = setup(t);
  const u16 = (...values) => Buffer.concat(values.map((value) => { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; }));
  file('table.png', Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1'), u16(0, 640, 0, 480), Buffer.alloc(9)]));
  file('icon.gif', Buffer.concat([Buffer.from('GIF89a'), u16(320, 200).swap16()]));
  file('pic.webp', Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0', 'latin1'), Buffer.from([0x7f, 0x02, 0, 0xdf, 0x01, 0])]));
  assert.equal((await run('read', { path: 'table.png' })).content[0].text, 'Read image file table.png [image/png, 640x480]');
  assert.equal((await run('read', { path: 'icon.gif' })).content[0].text, 'Read image file icon.gif [image/gif, 320x200]');
  assert.equal((await run('read', { path: 'pic.webp' })).content[0].text, 'Read image file pic.webp [image/webp, 640x480]');
});

test('read: portrait and small BMP files convert without upscaling', async (t) => {
  const { run, file } = setup(t);
  for (const [height, expected] of [[2000, 1600], [32, 32]]) {
    // 24-bit BMP: two pixels per row and two bytes of row padding.
    const bmp = Buffer.alloc(54 + 8 * height);
    bmp.write('BM');
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(2, 18);
    bmp.writeInt32LE(height, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    file('portrait.bmp', bmp);
    const { content: [note, image] } = await run('read', { path: 'portrait.bmp' });
    assert.match(note.text, height > 1600 ? /Resized from 2x2000 to 2x1600/ : /Converted 2x32 BMP to PNG/);
    assert.match(image.mimeType, /^image\/(png|jpeg)$/);
    assert.deepEqual(imageSize(Buffer.from(image.data, 'base64'), image.mimeType), [2, expected]);
  }
});

test('read: failed resize falls back to the previous dimension and byte limits', async (t) => {
  const { run, file } = setup(t);
  const u16 = (...values) => Buffer.concat(values.map((value) => { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; }));
  const png = (width, height) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1'), u16(0, width, 0, height), Buffer.alloc(9)]);
  const gif = Buffer.concat([Buffer.from('GIF89a'), u16(9000, 10).swap16()]);
  const jpeg = Buffer.concat([u16(0xffd8, 0xffe0, 4, 0, 0xffc4, 4, 0, 0xffc2, 17), Buffer.from([8]), u16(10, 9000), Buffer.alloc(10)]);
  const webp = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0', 'latin1'), Buffer.from([0x27, 0x23, 0, 9, 0, 0])]);
  for (const [name, bytes, size] of [['a.png', png(9000, 10), '9000x10'], ['b.gif', gif, '9000x10'], ['c.jpg', jpeg, '9000x10'], ['d.webp', webp, '9000x10'], ['e.png', png(7900, 7900), '7900x7900']]) {
    file(name, bytes);
    const { content } = await run('read', { path: name });
    assert.equal(content.length, 1, name);
    assert.ok(content[0].text.includes(`[Image omitted: ${size} pixels is too large`), content[0].text);
  }
  const original = png(2560, 1520);
  file('ok.png', original);
  assert.deepEqual((await run('read', { path: 'ok.png' })).content[1], {
    type: 'image', mimeType: 'image/png', data: original.toString('base64'),
  });
  file('too-many-bytes.png', Buffer.concat([original, Buffer.alloc(4 * 1024 * 1024)]));
  assert.match((await run('read', { path: 'too-many-bytes.png' })).content[0].text, /larger than the 4\.5MB/);
});

test('write creates directories and replaces content', async (t) => {
  const { cwd, text } = setup(t);
  assert.equal(await text('write', { path: 'a/b/c.txt', content: 'x' }), 'Successfully wrote to a/b/c.txt');
  await text('write', { path: 'a/b/c.txt', content: '' });
  assert.equal(readFileSync(join(cwd, 'a/b/c.txt'), 'utf8'), '');
});

test('edit applies several edits to the original at once', async (t) => {
  const { text, file } = setup(t);
  const path = file('f', 'alpha\nbeta\ngamma\ndelta\n');
  assert.equal(await text('edit', { path: 'f', edits: [
    { oldText: 'gamma', newText: 'beta' }, { oldText: 'alpha', newText: 'ALPHA' }, { oldText: 'delta\n', newText: '' },
  ] }), 'Successfully replaced 3 block(s) in f.');
  assert.equal(readFileSync(path, 'utf8'), 'ALPHA\nbeta\nbeta\n');
});

test('edit: errors name the edit and leave the file alone', async (t) => {
  const { run, file } = setup(t);
  const content = 'one two two\n';
  const path = file('f', content);
  const edit = (...edits) => run('edit', { path: 'f', edits: edits.map(([oldText, newText]) => ({ oldText, newText })) });
  await assert.rejects(edit(['nope', 'x']), /Could not find the exact text in f\./);
  await assert.rejects(edit(['one', 'x'], ['nope', 'x']), /Could not find edits\[1\] in f\./);
  await assert.rejects(edit(['two', 'x']), /Found 2 occurrences of the text in f\./);
  await assert.rejects(edit(['one two', 'x'], ['two two', 'y']), /edits\[0\] and edits\[1\] overlap in f\./);
  await assert.rejects(edit(['', 'x']), /oldText must not be empty/);
  await assert.rejects(edit(['one', 'one']), /No changes made to f\./);
  await assert.rejects(edit(), /at least one replacement/);
  await assert.rejects(run('edit', { path: 'missing', edits: [{ oldText: 'a', newText: 'b' }] }), /Could not edit file: missing\. Error code: ENOENT\./);
  file('bin', Buffer.from([0x61, 0xff, 0x62]));
  await assert.rejects(run('edit', { path: 'bin', edits: [{ oldText: 'a', newText: 'b' }] }), /not UTF-8 text/);
  assert.equal(readFileSync(path, 'utf8'), content);
});

test('edit: fuzzy matching touches only the matched lines, and an exact match is counted exactly', async (t) => {
  const { run, file } = setup(t);
  const path = file('f', 'say “hi” \nkeep “this” \nlast—line\n');
  await run('edit', { path: 'f', edits: [{ oldText: 'say "hi"\n', newText: 'say "bye"\n' }, { oldText: 'last-line', newText: 'end' }] });
  assert.equal(readFileSync(path, 'utf8'), 'say "bye"\nkeep “this” \nend\n');
  // Pi rejects this one: it counts both quotes as the same text.
  const exact = file('g', 'a "x"\na “x”\n');
  await run('edit', { path: 'g', edits: [{ oldText: 'a "x"', newText: 'b' }] });
  assert.equal(readFileSync(exact, 'utf8'), 'b\na “x”\n');
});

test('edit keeps CRLF line endings, a BOM and the file mode', async (t) => {
  const { run, file } = setup(t);
  const path = file('f', '\uFEFFone\r\ntwo\r\nthree\r\n');
  if (!windows) chmodSync(path, 0o755);
  await run('edit', { path: 'f', edits: [{ oldText: 'one\ntwo', newText: '1\n2\n2.5' }] });
  assert.equal(readFileSync(path, 'utf8'), '\uFEFF1\r\n2\r\n2.5\r\nthree\r\n');
  if (!windows) assert.equal(statSync(path).mode & 0o777, 0o755);
});

test('arguments are repaired where the intent is clear, and refused otherwise', () => {
  const args = (name, input, extra) => toolArguments(tools[name], { name, arguments: input, ...extra });
  const wanted = { path: 'f', edits: [{ oldText: 'a', newText: 'b' }] };
  assert.deepEqual(args('edit', { path: 'f', edits: '[{"oldText":"a","newText":"b"}]' }), wanted);
  assert.deepEqual(args('edit', { path: 'f', edits: { oldText: 'a', newText: 'b' } }), wanted);
  assert.deepEqual(args('edit', { path: 'f', oldText: 'a', newText: 'b' }), wanted);
  assert.deepEqual(args('read', { path: 'f', offset: '3', limit: null }), { path: 'f', offset: 3 });
  assert.throws(() => args('write', { path: 'f' }), /Validation failed for tool "write":\n {2}- content: is required\n\nReceived arguments:/);
  assert.throws(() => args('edit', { path: 'f', edits: [{ oldText: 'a' }] }), /edits\[0\]\.newText: is required/);
  assert.throws(() => args('read', {}, { argumentsError: 'arguments are not a JSON object: {' }), /Invalid arguments for tool "read"/);
});

test('bash: output, exit codes and environment', async (t) => {
  const { cwd, run, text } = setup(t);
  const [stdout, stderr, workingDirectory] = (await text('bash', {
    command: `echo out; echo err >&2; pwd${windows ? ' -W' : ''}`,
  })).split('\n');
  assert.deepEqual([stdout, stderr], ['out', 'err']);
  assert.equal(realpathSync.native(workingDirectory), realpathSync.native(cwd));
  assert.equal(await text('bash', { command: 'true' }), '(no output)');
  assert.equal(await text('bash', { command: 'echo minimal' }, { env: { PATH: process.env.PATH } }), 'minimal');
  const failed = await run('bash', { command: 'echo no; exit 3' });
  assert.deepEqual([failed.isError, failed.content[0].text], [true, 'no\n\nCommand exited with code 3']);
  if (!windows) assert.match(await text('bash', { command: 'kill -9 $$' }), /Command exited with code 137/);
  await assert.rejects(run('bash', { command: 'true', timeout: 0 }), /Invalid timeout/);
  await assert.rejects(run('bash', { command: 'true' }, { cwd: join(cwd, 'gone') }), /Working directory does not exist/);
});

test('bash: long output keeps the end and saves everything privately', async (t) => {
  const { text } = setup(t);
  const lines = await text('bash', { command: 'seq 1 5000' });
  const [, path] = /\n\n\[Showing lines 3001-5000 of 5000\. Full output: (.*)\]$/.exec(lines);
  t.after(() => rmSync(path));
  assert.match(lines, /^3001\n/);
  assert.equal(readFileSync(path, 'utf8').split('\n').length, 5001);
  if (!windows) assert.equal(statSync(path).mode & 0o777, 0o600);
  const long = await text('bash', { command: "head -c 300000 /dev/zero | tr '\\0' x" });
  const [, longPath] = /^x{51200}\n\n\[Showing last 50\.0KB of line 1 \(line is 293\.0KB\)\. Full output: (.*)\]$/.exec(long);
  t.after(() => rmSync(longPath));
});

test('bash: no default timeout, optional timeout still enforced, and cancel kills group keeping output', { timeout: 20000 }, async (t) => {
  assert.match(tools.bash.parameters.properties.timeout.description, /no default timeout/);
  const { cwd, run } = setup(t);
  const slow = '(sleep 3; touch survived) & echo started; sleep 30';
  const timedOut = await run('bash', { command: slow, timeout: 0.3 });
  assert.deepEqual([timedOut.isError, timedOut.content[0].text], [true, 'started\n\nCommand timed out after 0.3 seconds']);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const aborted = await run('bash', { command: slow }, { signal: controller.signal });
  assert.equal(aborted.content[0].text, 'started\n\nCommand aborted');
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(existsSync(join(cwd, 'survived')), false);
});

test('bash returns although a background process keeps the pipes open', { timeout: 5000 }, async (t) => {
  const { text } = setup(t);
  assert.equal(await text('bash', { command: 'sleep 6 & echo done' }), 'done');
});

test('read: a 48 megapixel phone photo is resized', async (t) => {
  const { run, file } = setup(t);
  const photo = new PhotonImage(new Uint8Array(8064 * 6048 * 4).fill(255), 8064, 6048);
  file('phone.jpg', photo.get_bytes_jpeg(80));
  photo.free();
  const { content: [note, image] } = await run('read', { path: 'phone.jpg' });
  assert.match(note.text, /Resized from 8064x6048 to 1600x1200 pixels/);
  assert.deepEqual(imageSize(Buffer.from(image.data, 'base64'), image.mimeType), [1600, 1200]);
});

test('read: HEIC and AVIF are named, not shown as text', async (t) => {
  const { run, file } = setup(t);
  for (const [brand, type] of [['heic', 'heic'], ['mif1', 'heic'], ['avif', 'avif']]) {
    file(`photo.${brand}`, Buffer.concat([Buffer.from(`\0\0\0\x18ftyp${brand}\0\0\0\0`, 'latin1'), Buffer.alloc(5000, 0xd7)]));
    const { content } = await run('read', { path: `photo.${brand}` });
    assert.equal(content.length, 1);
    assert.match(content[0].text, new RegExp(`\\[image/${type}\\]\\n\\[Image omitted: .*convert it to JPEG`));
  }
  file('notes.txt', 'the ftypheic box');
  assert.equal((await run('read', { path: 'notes.txt' })).content[0].text, 'the ftypheic box');
});
