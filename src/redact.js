/** A function that replaces every known API key in strings, arrays and objects with `[redacted]`. */
export function createRedactor({ records = [], config = {}, env = process.env }) {
  const names = new Set(['LLMPROXY_KEY', ...records.map((record) => record?.miniplayer?.key_env).filter(Boolean)]);
  const secrets = [...[...names].map((name) => env[name]), ...Object.values(config.provider ?? {}).map((settings) => settings?.apiKey)]
    .filter((value) => typeof value === 'string' && value.length >= 6)
    .sort((a, b) => b.length - a.length);
  const redact = (value) => {
    if (typeof value === 'string') return secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
    return value;
  };
  return secrets.length ? redact : (value) => value;
}
