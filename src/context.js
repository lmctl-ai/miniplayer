// What a session is told before the conversation: the sections of the system prompt.
// Section names, order and wording follow pi; see THIRD_PARTY_NOTICES.md.
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { configPath } from './config.js';
import { modelRef } from './messages.js';
import { isInside } from './tools/paths.js';

export const MAX_CONTEXT_FILE_BYTES = 32 * 1024;
const CONTEXT_FILE_NAMES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']; // the first one found in a directory counts

/**
 * The start of a text file, or null when there is no such file. A project can ship a symlink to any file, so one that
 * leaves its directory is only followed where `mayRead` allows it.
 */
async function readCapped(path, mayRead) {
  let handle;
  try {
    const real = await realpath(path);
    if (!isInside(await realpath(dirname(path)), real) && !mayRead(real)) throw new Error(`it is a link to ${real}, outside the permitted directories`);
    handle = await open(real, 'r');
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(MAX_CONTEXT_FILE_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) break;
    }
    const text = buffer.subarray(0, Math.min(length, MAX_CONTEXT_FILE_BYTES)).toString('utf8');
    return length > MAX_CONTEXT_FILE_BYTES ? `${text}\n[${basename(path)} truncated at 32 KiB]` : text;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  } finally { await handle?.close(); }
}

/** Instruction files from the config directory, then from the filesystem root down to `cwd`: [{ path, content }]. */
export async function loadContextFiles({ cwd, env = process.env, warn = () => {}, mayRead = () => true }) {
  const directories = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    directories.unshift(dir);
    if (dir === dirname(dir)) break;
  }
  const own = dirname(configPath(env)); // the user's own directory, which no project controls
  directories.unshift(own);
  const files = [];
  const seen = new Set();
  for (const directory of directories) {
    for (const name of CONTEXT_FILE_NAMES) {
      const path = join(directory, name);
      try {
        const content = await readCapped(path, directory === own ? () => true : mayRead);
        if (content === null) continue;
        const real = await realpath(path);
        if (!seen.has(real) && content.trim()) files.push({ path, content });
        seen.add(real);
      } catch (error) { warn(`Could not read ${path}: ${error.message}`); }
      break;
    }
  }
  return files;
}

/** The index of the project's notes, when there is one. */
export async function loadMemoryIndex({ cwd, warn = () => {}, mayRead = () => true }) {
  const path = join(cwd, 'durable-memory', 'index.md');
  try {
    const content = await readCapped(path, (real) => isInside(cwd, real) || mayRead(real));
    return content?.trim() ? [{ path, content: `${content.trimEnd()}\n\ndurable-memory/ holds notes for future sessions; keep index.md as a table of contents of one-line pointers.` }] : [];
  } catch (error) {
    warn(`Could not read ${path}: ${error.message}`);
    return [];
  }
}

const tag = (name, text) => `<${name}>\n${text}\n</${name}>`;

/** The prompt sections for one model. `outlines` maps a tool name to the list of operations it printed. */
export function promptSections({ cwd, tools, record, files = [], outlines = {} }) {
  const { id } = modelRef(record); // what -m takes, proxy prefix included
  // Without tools the prompt must not mention any: models then write tool calls as text.
  const rules = [...new Set([
    ...(tools.some(({ name }) => name === 'bash') ? ['Use bash for file operations like ls, rg, find'] : []),
    ...tools.flatMap((tool) => tool.guidelines),
    'Be concise in your responses',
    ...(tools.length ? ['Show file paths clearly when working with files'] : []),
  ])];
  const listed = Object.entries(outlines).filter(([name]) => tools.some((tool) => tool.name === name));
  return {
    preamble: `You are a coding assistant running inside miniplayer.${tools.length ? ' Help users inspect files, run commands, and modify code.' : ''}`,
    ...(tools.length ? {
      tools: tag('tools', [
        tools.map((tool) => `- ${tool.name}: ${tool.snippet}`).join('\n'),
        ...listed.map(([name, outline]) => `Operations of ${name}, passed as args (["--help"] shows details):\n${outline}`),
        'Additional tools may be available.',
      ].join('\n\n')),
    } : {}),
    rules: tag('rules', rules.map((rule) => `- ${rule}`).join('\n')),
    ...(files.length ? {
      project_context: tag('project_context', `Project-specific instructions and guidelines:\n\n${files
        .map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`).join('\n\n')}`),
    } : {}),
    model: tag('model', `You are powered by the model ${id}.`),
    cwd: tag('cwd', cwd.replaceAll('\\', '/')),
  };
}
