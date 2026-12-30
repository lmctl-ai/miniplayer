import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const write = {
  name: 'write',
  description: "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to write (relative or absolute)' },
      content: { type: 'string', description: 'Content to write to the file' },
    },
    required: ['path', 'content'],
  },
  snippet: 'Create or overwrite files',
  guidelines: ['Use write only for new files or complete rewrites.'],
  async execute({ path: shown, content }, { path }) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, 'utf8');
    return { content: [{ type: 'text', text: `Successfully wrote to ${shown}` }] };
  },
};
