export const DEFAULT_RETRY_BACKOFF_MS = 2000;
export const MAX_TRANSIENT_RETRIES = 1;
export const TRANSIENT_UPSTREAM_STATUSES = [408, 429, 502, 503, 504, 520, 522, 524];
export const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

const TRANSIENT_NETWORK_MESSAGE = /fetch failed|network error|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|premature close|terminated|连接.*(?:断开|重置|失败)|结束标志之前断开/i;

export function normalizeTransientRetry(value, { invalid } = {}) {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  throw (invalid ? invalid('瞬时异常重试开关无效') : new Error('瞬时异常重试开关无效'));
}

export function isTransientNetworkError(error) {
  if (!error || error.sampleSemanticFailure || error.responsePartIdentity || error.responsePartLimit || error.responseOutputLimit || error.usageStorage) {
    return false;
  }
  if (error.transientNetwork === true) return true;
  const code = error.code || error.cause?.code;
  if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (error.status || Number.isInteger(error.upstreamStatus)) return false;
  return TRANSIENT_NETWORK_MESSAGE.test(String(error?.message || error || ''));
}

export function isTransientRetryable(failure, control) {
  if (!control?.fetchCalled || control?.reason || control?.abort?.signal?.aborted) return false;
  if (!failure || failure.sampleSemanticFailure || failure.responsePartIdentity || failure.responsePartLimit || failure.responseOutputLimit || failure.usageStorage) {
    return false;
  }
  if (Number.isInteger(failure.upstreamStatus)) {
    return TRANSIENT_UPSTREAM_STATUSES.includes(failure.upstreamStatus);
  }
  return isTransientNetworkError(failure);
}
