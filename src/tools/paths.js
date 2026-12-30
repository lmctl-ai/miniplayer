import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function expandPath(path, cwd) {
  if (path.startsWith('file://')) return fileURLToPath(path);
  if (path === '~') return homedir();
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) return join(homedir(), path.slice(2));
  return resolve(cwd, path);
}

/** The path with every symlink resolved, including a last one whose target does not exist yet. */
export async function realTarget(path, depth = 0) {
  if (depth > 40) throw Object.assign(new Error(`ELOOP: too many symbolic links, open '${path}'`), { code: 'ELOOP' });
  try { return await realpath(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parent = dirname(path);
  if (parent === path) return path;
  let link = null;
  try { if ((await lstat(path)).isSymbolicLink()) link = await readlink(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const realParent = await realTarget(parent, depth + 1);
  return link === null ? join(realParent, basename(path)) : realTarget(resolve(realParent, link), depth + 1);
}

/** The one path a tool call may open: `~` and file:// expanded, absolute, no symlinks left. */
export const resolveToolPath = (path, cwd) => realTarget(expandPath(path, cwd));

export function isInside(directory, path) {
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const rest = relative(fold(directory), fold(path));
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}
