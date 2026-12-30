// Session notes for `durableMemory`: a Markdown file in durable-memory/ and a line about it in index.md.
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { realTarget } from './tools/paths.js';

/** `check` throws when a resolved path may not be written; durable-memory/ or its index may be a link to elsewhere. */
export async function writeSessionNotes(cwd, text, { now = new Date(), check = () => {} } = {}) {
  const index = await realTarget(join(cwd, 'durable-memory', 'index.md'));
  const directory = await realTarget(join(cwd, 'durable-memory'));
  check(index);
  check(directory);
  await mkdir(directory, { recursive: true });
  await mkdir(dirname(index), { recursive: true });
  const stamp = now.toISOString().slice(0, 19); // 2026-01-31T10:20:30
  const base = `${stamp.slice(0, 10)}-${stamp.slice(11).replaceAll(':', '')}-session-notes`;
  let name;
  for (let n = 0; ; n += 1) {
    name = `${base}${n ? `-${n}` : ''}.md`;
    try {
      await writeFile(join(directory, name), `${text.trim()}\n`, { flag: 'wx' });
      break;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const existing = await readFile(index, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  await appendFile(index, `${existing && !existing.endsWith('\n') ? '\n' : ''}- [${name}](./${name}): Session notes from ${stamp.replace('T', ' ')} UTC\n`);
  return `durable-memory/${name}`;
}
