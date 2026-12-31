import { MiniplayerError } from './errors.js';

const CONNECTIVITY_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR', 'UND_ERR_ABORTED',
]);

function errorChain(error) {
  const seen = new Set();
  const chain = [];
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function isRateLimitError(error) {
  for (const current of errorChain(error)) {
    if (current.statusCode === 429 || current.status === 429 || current.response?.status === 429) return true;
    const details = [current.name, current.message, current.code, current.data?.error?.code, current.data?.error?.message].filter(Boolean).join(' ');
    if (/\b429\b|rate[\s_-]*limit|too many requests|quota exceeded|resource exhausted|exceeded[^\n]*quota/i.test(details)) return true;
  }
  return false;
}

export function isFailoverError(error) {
  if (isRateLimitError(error)) return true;
  const chain = errorChain(error);
  if (chain.some(current => {
    const status = current.statusCode ?? current.status ?? current.response?.status;
    return Number.isInteger(status) && status >= 400;
  })) return false;
  return chain.some(current => {
    if (CONNECTIVITY_CODES.has(current.code) || CONNECTIVITY_CODES.has(current.cause?.code)) return true;
    const details = [current.name, current.message, current.code].filter(Boolean).join(' ');
    return /\bAbortError\b|\bTimeoutError\b|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEHOSTUNREACH\b|\bENETUNREACH\b|fetch failed|socket hang\s*up|network (?:error|request failed)|connection (?:refused|reset)|connect(?:ion)? timed out|operation was aborted|request (?:aborted|timed out)/i.test(details);
  });
}

/** Only rate limits and lost connections advance to another provider. */
export async function generateFromPool(candidates, generate, { signal, debug } = {}) {
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      return await generate(candidate);
    } catch (error) {
      signal?.throwIfAborted();
      if (!isFailoverError(error)) throw error;
      debug?.(`pool model "${candidate.selector}" hit a failover error; trying next model`);
    }
  }
  throw new MiniplayerError(`Provider pool exhausted; tried: ${candidates.map(({ selector }) => selector).join(', ')}. Specify a model with -m/--model.`);
}
