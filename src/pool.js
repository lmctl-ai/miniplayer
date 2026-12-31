import { MiniplayerError } from './errors.js';

export const MODEL_SELECTION_HINT = 'Specify -m/--model; list routed models with miniplayer models --routed.';

const PRE_CONNECT_CODES = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'EAI_NONAME', 'UND_ERR_CONNECT_TIMEOUT',
]);

export function isFailoverError(error, { hasNext = true } = {}) {
  function eligible(current, ancestors) {
    if (!current || ancestors.has(current)) return false;
    const status = current.statusCode ?? current.status ?? current.response?.status;
    if (Number.isInteger(status) && status >= 100) return status === 429 && hasNext;
    if (current.name === 'AbortError' || current.name === 'TimeoutError') return false;
    const seen = new Set(ancestors).add(current);
    // Node may try multiple addresses. Every failure must be safe to retry.
    if (Array.isArray(current.errors)) {
      return current.errors.length > 0 && current.errors.every(cause => eligible(cause, seen));
    }
    if (current.cause) return eligible(current.cause, seen);
    // A bare ETIMEDOUT could be a timeout after the request was sent.
    return PRE_CONNECT_CODES.has(current.code) || (current.code === 'ETIMEDOUT' && current.syscall === 'connect');
  }
  return eligible(error, new Set());
}

/** Only HTTP 429 and failures known to precede sending advance to another provider. */
export async function generateFromPool(candidates, generate, { signal, debug } = {}) {
  for (const [index, candidate] of candidates.entries()) {
    const hasNext = index + 1 < candidates.length;
    signal?.throwIfAborted();
    debug?.(`trying pool model "${candidate.selector}"`);
    try {
      return await generate(candidate, { hasNext });
    } catch (error) {
      signal?.throwIfAborted();
      if (!isFailoverError(error, { hasNext })) throw error;
      debug?.(`pool model "${candidate.selector}" hit a failover error`);
    }
  }
  throw new MiniplayerError(`Provider pool exhausted; tried: ${candidates.map(({ selector }) => selector).join(', ')}. ${MODEL_SELECTION_HINT}`);
}
