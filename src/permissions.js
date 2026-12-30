// What tools may do. Decided once from the user's config and flags, never by asking, and never from the
// project directory. A policy, not a sandbox: with `bash` allowed, the path limits are advisory.
import { MiniplayerError } from './errors.js';
import { expandPath, isInside, realTarget } from './tools/paths.js';

export const PERMISSION_LEVELS = ['read-only', 'workspace', 'full'];
const LEVEL_NEEDED = { read: 'read-only', edit: 'workspace', write: 'workspace' }; // everything else needs full

export function validatePermissions(permissions, toolNames, where) {
  const fail = (message) => { throw new MiniplayerError(`${where} ${message}`); };
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) fail('field "permissions" must be an object');
  const unknown = Object.keys(permissions).find((key) => !['level', 'roots', 'tools'].includes(key));
  if (unknown) fail(`permissions has an unknown field "${unknown}"`);
  const { level, roots, tools } = permissions;
  if (level !== undefined && !PERMISSION_LEVELS.includes(level)) fail(`permissions.level must be one of ${PERMISSION_LEVELS.join(', ')}`);
  if (roots !== undefined && !(Array.isArray(roots) && roots.every((root) => typeof root === 'string' && root))) fail('permissions.roots must be an array of paths');
  if (tools === undefined) return;
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) fail('permissions.tools must be an object');
  for (const [name, value] of Object.entries(tools)) {
    // A misspelt "deny" must not pass silently.
    if (!toolNames.includes(name)) fail(`permissions.tools names an unknown tool "${name}" (known: ${toolNames.join(', ')})`);
    if (value !== 'allow' && value !== 'deny') fail(`permissions.tools.${name} must be "allow" or "deny"`);
  }
}

/** `level` is the --permissions flag: it replaces the configured level, and no configured "allow" can exceed it. */
export async function createPolicy({ permissions = {}, level: flag, cwd, protectedPaths = [] }) {
  if (flag !== undefined && !PERMISSION_LEVELS.includes(flag)) throw new MiniplayerError(`--permissions must be one of ${PERMISSION_LEVELS.join(', ')}`);
  const level = flag ?? permissions.level ?? 'full';
  const reaches = (name) => PERMISSION_LEVELS.indexOf(level) >= PERMISSION_LEVELS.indexOf(LEVEL_NEEDED[name] ?? 'full');
  const allowed = (name) => {
    const rule = permissions.tools?.[name];
    return rule !== 'deny' && (reaches(name) || (rule === 'allow' && flag === undefined));
  };
  const roots = await Promise.all([cwd, ...(permissions.roots ?? [])].map((root) => realTarget(expandPath(root, cwd))));
  const refused = await Promise.all(protectedPaths.map((path) => realTarget(path)));
  return {
    level, roots, allowed,
    /** Whether a resolved path is within reach of this level, whatever tool asks. */
    reachable: (path) => level === 'full' || roots.some((root) => isInside(root, path)),
    /** Throws the reason when this call may not run. `path` is the resolved path the tool will open. */
    check(name, path) {
      if (!allowed(name)) {
        const rule = permissions.tools?.[name] === 'deny' ? `denied by permissions.tools.${name}` : `not allowed at permission level "${level}"`;
        throw new Error(`Permission denied: the ${name} tool is ${rule}.`);
      }
      if (path === undefined || level === 'full') return;
      if (!roots.some((root) => isInside(root, path))) {
        throw new Error(`Permission denied: ${path} is outside the directories permission level "${level}" allows (${roots.join(', ')}).`);
      }
      if (name !== 'read' && refused.some((guarded) => isInside(guarded, path))) {
        throw new Error(`Permission denied: ${path} belongs to miniplayer's own config or sessions.`);
      }
    },
  };
}
