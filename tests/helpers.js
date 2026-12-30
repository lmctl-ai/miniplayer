import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Shared test data: catalog records with routes, as lmprice publishes them.
const ROUTES = {
  ollama: { sdk: 'openai-compatible', base_url: 'http://localhost:11434/v1', key_env: null },
  deepseek: { sdk: 'openai-compatible', base_url: 'https://api.deepseek.com', key_env: 'DEEPSEEK_API_KEY' },
  openrouter: { sdk: 'openai-compatible', base_url: 'https://openrouter.ai/api/v1', key_env: 'OPENROUTER_API_KEY' },
  moonshot: { sdk: 'openai-compatible', base_url: 'https://api.moonshot.ai/v1', key_env: 'MOONSHOT_API_KEY' },
  openai: { sdk: 'openai', base_url: null, key_env: 'OPENAI_API_KEY' },
  anthropic: { sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY' },
  gemini: { sdk: 'google', base_url: null, key_env: 'GOOGLE_GENERATIVE_AI_API_KEY' },
};

/** A routed catalog record for a full `provider/model` id. */
export function routed(id, extra = {}) {
  const provider = id.slice(0, id.indexOf('/'));
  const model = id.slice(provider.length + 1);
  return {
    record_id: `litellm:${id}`, source: provider === 'openrouter' ? 'openrouter' : 'litellm', provider, mode: 'chat',
    vendor_model_id: model, source_model_id: id, miniplayer: { id, provider, model, ...ROUTES[provider] }, ...extra,
  };
}

/** Every session file under a MINIPLAYER_HOME, parsed: [{ path, header, entries, messages }]. */
export function readSessions(home) {
  return readdirSync(join(home, 'sessions'), { recursive: true }).filter((name) => name.endsWith('.jsonl')).sort().map((name) => {
    const path = join(home, 'sessions', name);
    const [header, ...entries] = readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    return { path, header, entries, messages: entries.filter((entry) => entry.type === 'message').map((entry) => entry.message) };
  });
}
