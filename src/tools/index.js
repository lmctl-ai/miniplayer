import { createExternalTools } from '../external-tools.js';
import { bash } from './bash.js';
import { edit } from './edit.js';
import { read } from './read.js';
import { write } from './write.js';

export const BUILT_IN_TOOLS = [read, bash, edit, write];
export const BUILT_IN_TOOL_NAMES = BUILT_IN_TOOLS.map((tool) => tool.name);

/** The built-in tools and the ones from the config, in the order they are declared. */
export function createTools(config = {}) {
  return [...BUILT_IN_TOOLS, ...createExternalTools(config.tools)];
}

function check(schema, value, path, errors) {
  if (schema.type === 'number') {
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: must be a number`);
    return value;
  }
  if (schema.type === 'string') {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value !== 'string') errors.push(`${path}: must be a string`);
    return value;
  }
  if (schema.type === 'array') {
    let items = value;
    if (typeof items === 'string') try { items = JSON.parse(items); } catch { /* one plain item */ }
    if (!Array.isArray(items)) items = [items];
    return items.map((item, i) => check(schema.items, item, `${path}[${i}]`, errors));
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${path || 'arguments'}: must be an object`);
    return value;
  }
  const out = { ...value };
  for (const [name, property] of Object.entries(schema.properties)) {
    const at = path ? `${path}.${name}` : name;
    if (out[name] === undefined || out[name] === null) {
      delete out[name]; // models send null for an option they leave out
      if (schema.required?.includes(name)) errors.push(`${at}: is required`);
    } else out[name] = check(property, out[name], at, errors);
  }
  return out;
}

/** A call's arguments, repaired where the intent is clear, or an error the model can act on. */
export function toolArguments(tool, call) {
  if (call.argumentsError) throw new Error(`Invalid arguments for tool "${call.name}": ${call.argumentsError}`);
  const errors = [];
  const args = check(tool.parameters, tool.prepare ? tool.prepare(call.arguments) : call.arguments, '', errors);
  if (errors.length > 0) {
    throw new Error(`Validation failed for tool "${call.name}":\n${errors.map((error) => `  - ${error}`).join('\n')}\n\nReceived arguments:\n${JSON.stringify(call.arguments, null, 2)}`);
  }
  return args;
}
